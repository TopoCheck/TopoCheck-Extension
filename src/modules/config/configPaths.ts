import * as path from "path";
import type { Device } from "../topology/models";

export const configFolders = {
    generate: "Generierte Konfigurationen",
    write: "Eigene Konfigurationen"
};

export function configFileName(device: Device): string {
    const name = device.hostname.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
    return `${name || "topologie"}.cfg`;
}

export function samePath(left: string, right: string): boolean {
    return path.relative(path.resolve(left), path.resolve(right)) === "";
}
