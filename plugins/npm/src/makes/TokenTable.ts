import {CliTable} from "@wocker/prompts";
import {NpmToken} from "../types/NpmToken";
import {NPM_TOKEN_ID_LENGTH} from "../env";


const formatDate = (date?: string | null): string => {
    return date ? String(date).slice(0, 10) : "";
};

export class TokenTable extends CliTable<NpmToken> {
    public constructor() {
        super({
            headers: [
                {
                    label: "ID",
                    name: "key",
                    format: (key) => key.slice(0, NPM_TOKEN_ID_LENGTH)
                },
                {
                    label: "Name",
                    name: "name"
                },
                {
                    label: "Token",
                    name: "token",
                    format: (token) => `${token}…`
                },
                {
                    label: "Packages",
                    name: "scopes",
                    format: (scopes) => (scopes || []).map((scope) => scope.name).join(", ")
                },
                {
                    label: "Created",
                    name: "created",
                    format: (created) => formatDate(created)
                },
                {
                    label: "Expires",
                    name: "expiry",
                    format: (expiry) => expiry ? formatDate(expiry) : "never"
                },
                {
                    label: "Last used",
                    name: "accessed",
                    format: (accessed) => formatDate(accessed)
                }
            ]
        });
    }
}
