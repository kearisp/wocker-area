import {
    Controller,
    Description,
    Command,
    Option,
    Param,
    Event
} from "@wocker/core";
import {promptInput} from "@wocker/prompts";
import {NpmService} from "../services/NpmService";
import {MailService} from "../services/MailService";
import {TokenTable} from "../makes/TokenTable";


@Controller()
@Description("Npm commands")
export class NpmController {
    public constructor(
        protected readonly npmService: NpmService,
        protected readonly mailService: MailService
    ) {}

    @Command("npm:test")
    public async test() {
        console.log(process.stdin.isTTY, process.stdout.isTTY);

        await promptInput({
            message: "npm password",
            type: "password"
        });

        return "";
    }

    @Command("npm:wait-otp")
    public async waitOtp() {
        await this.mailService.connect();

        const otp = await this.npmService.getOTP();

        console.log(`OTP: ${otp}`);
    }

    @Command("npm:login")
    public async login() {
        await this.npmService.login();
    }

    @Command("npm:create-token [package]")
    @Description("Create token for package")
    public async createToken(
        @Param("package")
        @Description("Package name")
        packageName?: string
    ) {
        if(!packageName) {
            packageName = await promptInput({
                type: "text",
                required: true,
                message: "Package name"
            });
        }

        await this.npmService.createToken(packageName);
    }

    @Command("npm:list-tokens")
    @Description("List access tokens")
    public async listTokens(
        @Option("name", "n")
        @Description("Filter by token name")
        name?: string,
        @Option("package", "p")
        @Description("Filter by package or scope the token is limited to")
        packageName?: string,
        @Option("expired", "e")
        @Description("Show only expired tokens")
        expired?: boolean
    ): Promise<string> {
        const tokens = await this.npmService.listTokens({
            name,
            package: packageName,
            expired
        });

        if(tokens.length === 0) {
            return "No tokens found";
        }

        const table = new TokenTable();

        table.push(...tokens);

        return table.toString();
    }

    @Command("npm:delete-token [token]")
    @Description("Delete an access token")
    public async deleteToken(
        @Param("token")
        @Description("Token ID from the list, or the first characters of its key")
        token?: string,
        @Option("yes", "y")
        @Description("Skip confirmation")
        yes?: boolean
    ): Promise<string> {
        return this.npmService.deleteToken(token, yes);
    }

    @Event("finish")
    public async event() {
        await this.mailService.disconnect();
    }
}
