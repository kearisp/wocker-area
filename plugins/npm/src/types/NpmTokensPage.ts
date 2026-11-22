import {NpmToken} from "./NpmToken";


export type NpmTokensPage = {
    objects: NpmToken[];
    urls?: {
        next?: string | null;
    };
};
