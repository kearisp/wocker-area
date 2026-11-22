import type {FetchMessageObject} from "imapflow";


export class Message {
    public constructor(
        protected readonly data: FetchMessageObject
    ) {}

    public async html() {
        if(!this.data.source) {
            return null;
        }

        const {simpleParser} = await import("mailparser");
        const {parse: parseHtml} = await import("node-html-parser");

        const parsedMail = await simpleParser(this.data.source);

        return parseHtml(parsedMail.html || "");
    }
}
