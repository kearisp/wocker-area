import {
    Injectable,
    KeystoreService,
    LogService
} from "@wocker/core";
import {
    promptConfirm,
    promptInput,
    promptSelect
} from "@wocker/prompts";
import {
    Http,
    HttpResponse,
    HttpResponseException
} from "@wocker/helpers";
import OS from "os";
import Path from "path";
import {MailService} from "./MailService";
import {NpmToken} from "../types/NpmToken";
import {NpmTokenFilter} from "../types/NpmTokenFilter";
import {NpmTokensPage} from "../types/NpmTokensPage";
import {
    NPM_LOGIN_KEY,
    NPM_PASSWORD_KEY,
    NPM_TOKENS_PATH,
    NPM_TOKEN_ID_LENGTH
} from "../env";


@Injectable()
export class NpmService {
    public constructor(
        protected readonly keystoreService: KeystoreService,
        protected readonly logService: LogService,
        protected readonly mailService: MailService
    ) {}

    public get client() {
        return Http
            .base("https://registry.npmjs.org")
            .withHeaders({
                "Content-Type": "application/json"
            });
    }

    protected async getToken() {
        const {default: Config} = await import("@npmcli/config");
        const { definitions, flatten, shorthands } = require("@npmcli/config/lib/definitions")

        const config = new Config({
            npmPath: Path.join(OS.homedir(), ".npmrc"),
            cwd: process.cwd(),
            definitions,
            flatten,
            shorthands
        });

        await config.load();

        return config.get("//registry.npmjs.org/:_authToken");
    }

    protected async getRootToken() {
        const NPM_TOKEN_KEY = "NPM_TOKEN";

        let token = await this.keystoreService.get(NPM_TOKEN_KEY);

        if(!token) {
            token = await promptInput({
                type: "password",
                required: true,
                message: "Token"
            });

            await this.keystoreService.set(NPM_TOKEN_KEY, token);
        }

        return token;
    }

    protected async getLogin() {
        let login = await this.keystoreService.get(NPM_LOGIN_KEY);

        if(!login) {
            login = await promptInput({
                type: "text",
                required: true,
                message: "Login"
            });

            await this.keystoreService.set(NPM_LOGIN_KEY, login);
        }

        return login;
    }

    protected async getPassword() {
        let password = await this.keystoreService.get(NPM_PASSWORD_KEY);

        if(!password) {
            password = await promptInput({
                type: "password",
                required: true,
                message: "Password"
            });

            await this.keystoreService.set(NPM_PASSWORD_KEY, password);
        }

        return password;
    }

    public async login() {
        // const login = await this.getLogin();
        // const password = await this.getPassword();
        //
        // const res = await this.client
        //     .post("/-/v1/login")
        //     .withJson({
        //         type: "user",
        //         name: await this.getLogin(),
        //         password: await this.getPassword(),
        //         roles: [],
        //         date: new Date().toISOString()
        //     })
        //     .send();
        //
        // console.log(res.status);
        // console.log(await res.json());
    }

    public async createToken(packageName: string) {
        const token = await this.getToken();
        const client = this.client.withHeaders({
            "Authorization": `Bearer ${token}`,
            "Content-Type": "application/json"
        });

        const data = {
            name: `Token for ${packageName}`,
            bypass_2fa: true,
            expires: 90,
            packages: [packageName],
            packages_and_scopes_permission: "read-write",
            password: await this.getPassword()
        };

        await this.mailService.connect();

        let res = await client.post("/-/npm/v1/tokens")
            .withJson(data)
            .expectStatus(() => true)
            .send();

        if(res.status === 401 && res.header("www-authenticate") === "OTP") {
            console.log(res.status, res.headers, await res.json());

            const otp = await this.getOTP();

            console.log("OTP:", otp);

            if(!otp) {
                throw new Error("Can't get otp");
            }

            res = await client.post("/-/npm/v1/tokens")
                .withHeader("npm-otp", otp)
                .withJson(data)
                .send();
        }

        console.log(res.status, await res.json());
    }

    public async listTokens(filter: NpmTokenFilter = {}): Promise<NpmToken[]> {
        const tokens = await this.fetchTokens(await this.getAuthorizedClient());

        const name = filter.name?.toLowerCase();
        const packageName = filter.package?.toLowerCase();
        const now = Date.now();

        return tokens.filter((token) => {
            if(name && !token.name?.toLowerCase().includes(name)) {
                return false;
            }

            if(packageName && !token.scopes?.some((scope) => scope.name.toLowerCase().includes(packageName))) {
                return false;
            }

            if(filter.expired && !(token.expiry && Date.parse(token.expiry) < now)) {
                return false;
            }

            return true;
        });
    }

    public async deleteToken(id?: string, yes?: boolean): Promise<string> {
        const client = await this.getAuthorizedClient();
        const tokens = await this.fetchTokens(client);
        const token = id
            ? this.findToken(tokens, id)
            : await this.selectToken(tokens);

        if(!yes) {
            const confirm = await promptConfirm({
                message: `Delete the "${token.name}" token (${token.token}…)? This action cannot be undone.`,
                default: false
            });

            if(!confirm) {
                throw new Error("Aborted");
            }
        }

        const res = await this.sendWithOtp((otp) => {
            const request = client
                .delete(`${NPM_TOKENS_PATH}/token/${token.key}`)
                .expectStatus(() => true);

            return (otp ? request.withHeader("npm-otp", otp) : request).send();
        });

        if(!res.ok) {
            throw new Error(`Failed to delete the token: status ${res.status}`);
        }

        return `Token "${token.name}" deleted`;
    }

    protected async getAuthorizedClient(): Promise<Http> {
        const token = await this.getToken();

        if(!token) {
            throw new Error("npm auth token not found, run \"npm login\" first");
        }

        return this.client.withHeaders({
            "Authorization": `Bearer ${token}`
        });
    }

    protected async fetchTokens(client: Http): Promise<NpmToken[]> {
        const tokens: NpmToken[] = [];

        let next: string | null | undefined = NPM_TOKENS_PATH;

        while(next) {
            try {
                const res: HttpResponse<NpmTokensPage> = await client
                    .get(next)
                    .expectStatus((status) => status >= 200 && status < 300)
                    .send<NpmTokensPage>();

                const page = await res.json();

                tokens.push(...page.objects);
                next = page.urls?.next;
            }
            catch(err) {
                if(err instanceof HttpResponseException && (err.status === 401 || err.status === 403)) {
                    // The tokens endpoint rejects granular access tokens, only a session token from "npm login" works
                    throw new Error(`npm rejected the auth token (status ${err.status}), a session token from "npm login" is required`);
                }

                throw err;
            }
        }

        return tokens;
    }

    protected findToken(tokens: NpmToken[], id: string): NpmToken {
        const matches = tokens.filter((token) => token.key.startsWith(id));

        if(matches.length > 1) {
            throw new Error(`Token ID "${id}" is ambiguous, pass more characters of the key`);
        }

        if(matches.length === 0) {
            throw new Error(`Token "${id}" not found`);
        }

        return matches[0];
    }

    protected async selectToken(tokens: NpmToken[]): Promise<NpmToken> {
        if(tokens.length === 0) {
            throw new Error("No tokens found");
        }

        if(!process.stdin.isTTY) {
            throw new Error("Pass the token ID");
        }

        const key = await promptSelect<string>({
            message: "Token",
            required: true,
            options: tokens.map((token) => {
                return {
                    label: `${token.key.slice(0, NPM_TOKEN_ID_LENGTH)} ${token.name} (${token.token}…)`,
                    value: token.key
                };
            })
        });

        return tokens.find((token) => token.key === key)!;
    }

    protected async sendWithOtp(send: (otp?: string) => Promise<HttpResponse>): Promise<HttpResponse> {
        let res = await send();

        if(res.status === 401 && /otp/i.test(res.header("www-authenticate") || "")) {
            await this.mailService.connect();

            const otp = await this.getOTP();

            if(!otp) {
                throw new Error("Can't get otp");
            }

            res = await send(otp);
        }

        return res;
    }

    public async getOTP() {
        console.log("Waiting for otp...");

        const message = await this.mailService.waitForEmailFrom("support@npmjs.com");

        if(!message) {
            return null;
        }

        const root = await message.html();

        if(!root) {
            return null;
        }

        const element = root.querySelectorAll("strong.text-gray-dark").find((element) => {
            return /^[0-9]+$/.test(element.innerText);
        });

        return element?.innerText || null;
    }
}
