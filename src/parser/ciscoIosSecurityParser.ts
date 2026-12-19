import { AclProtocol, Ipv4AclConfiguration, Ipv4AclRule, NatProtocol, PatProtocol, StaticNatMapping } from "../models/ciscoProtocols";
import { isValidIpv4Address } from "../models/ipv4";
import { resolveInterfaceName } from "./ciscoIosAbbreviations";

type Report = (token: number, message: string, severity?: "error" | "warning") => void;

/** Zero-based source lines for valid entries, including forward references. */
export interface AclSource {
  header?: number;
  rules: number[];
  bindings: (NonNullable<Ipv4AclConfiguration["binding"]> & { line: number })[];
}

function parseRule(tokens: string[], report: Report): Ipv4AclRule | undefined {
  const action = tokens[0].toLowerCase();
  if (action !== "permit" && action !== "deny") {
    report(0, "Ungültige ACL-Aktion. Erwartet: permit oder deny.");
    return;
  }
  if (!tokens[1]) {
    report(1, "Unvollständige ACL-Regel. Nach der Aktion fehlt das Protokoll ip.");
    return;
  }
  if (tokens[1].toLowerCase() !== "ip") {
    report(1, "TopoCheck unterstützt in Extended ACLs derzeit nur das Protokoll ip.", "warning");
    return;
  }

  let index = 2;
  function readAddress(label: string) {
    const first = tokens[index]?.toLowerCase();
    if (!first) {
      report(index, `ACL-Regel unvollständig. ${label} fehlt.`);
      return;
    }
    if (first === "any") {
      index++;
      return { address: "any", wildcard: "" };
    }
    const host = first === "host";
    if (host) {
      index++;
    }
    const address = tokens[index];
    if (!address || !isValidIpv4Address(address)) {
      report(index, `${label}: Gültige IPv4-Adresse erwartet.`);
      return;
    }
    index++;
    if (host) {
      return { address, wildcard: "" };
    }
    const wildcard = tokens[index];
    if (!wildcard || !isValidIpv4Address(wildcard)) {
      report(index, `${label}: Gültige IPv4-Wildcard-Maske erwartet.`);
      return;
    }
    index++;
    return { address, wildcard };
  }

  const source = readAddress("Quelle");
  const destination = source && readAddress("Ziel");
  if (!source || !destination) {
    return;
  }
  if (index < tokens.length) {
    report(index, "Unerwartete Angabe nach dem ACL-Ziel.");
    return;
  }
  return {
    action, source: source.address, sourceWildcard: source.wildcard,
    destination: destination.address, destinationWildcard: destination.wildcard
  };
}

/** Keep all role declarations, even for incomplete configurations and PAT-only routers. */
export interface NatSource {
  roles: { interfaceId: string; role: "inside" | "outside"; line: number }[];
  mappingLines: number[];
  patRules: { aclName: string; outsideName: string; line: number }[];
  hasInvalidPat?: boolean;
}

/** Security commands supported by the H3.d generator. */
export class CiscoIosSecurityParser {
  public readonly natSource: NatSource = { roles: [], mappingLines: [], patRules: [] };
  private readonly mappings: StaticNatMapping[] = [];
  private readonly lists = new Map<string, Ipv4AclConfiguration>();
  public readonly sources = new Map<string, AclSource>();
  private current?: Ipv4AclConfiguration;

  private source(name: string): AclSource {
    let source = this.sources.get(name);
    if (!source) {
      source = { rules: [], bindings: [] };
      this.sources.set(name, source);
    }
    return source;
  }

  public resetContext(): void {
    this.current = undefined;
  }

  public parseNat(command: string, interfaceId: string | undefined, report: Report, index: number): void {
    const [, , role, source, kind, localAddress, globalAddress, extra] = command.toLowerCase().split(" ");
    if (role !== "inside" && role !== "outside") {
      report(2, "Ungültige NAT-Rolle. Erwartet: ip nat inside oder ip nat outside.");
      return;
    }
    if (!source) {
      if (!interfaceId) {
        report(2, "Eine NAT-Rolle benötigt einen Interface-Abschnitt.");
      } else {
        this.natSource.roles.push({ interfaceId, role, line: index });
      }
      return;
    }
    if (role !== "inside" || source !== "source") {
      report(3, "Unerwartete Angabe nach der NAT-Rolle. NAT- und PAT-Regeln beginnen mit ip nat inside source.");
    } else if (kind === "list") {
      this.parsePat(command, report, index);
    } else if (kind !== "static") {
      report(4, "Nach ip nat inside source wird static für NAT oder list für PAT erwartet.");
    } else if (!localAddress || !isValidIpv4Address(localAddress)) {
      report(5, "Statisches NAT: Lokale IPv4-Adresse fehlt oder ist ungültig.");
    } else if (!globalAddress || !isValidIpv4Address(globalAddress)) {
      report(6, "Statisches NAT: Globale IPv4-Adresse fehlt oder ist ungültig.");
    } else if (extra) {
      report(7, "Unerwartete Angabe nach der globalen NAT-Adresse.");
    } else {
      this.mappings.push({ localAddress, globalAddress });
      this.natSource.mappingLines.push(index);
    }
  }

  private parsePat(command: string, report: Report, index: number): void {
    // Preserve the ACL name exactly as written, independently of IOS keyword casing.
    const [aclName, keyword, port, overload, extra] = command.split(" ").slice(5);
    const outsideName = port && resolveInterfaceName(port);
    if (!aclName || (aclName.toLowerCase() === "interface" && keyword?.toLowerCase() !== "interface")) {
      report(5, "PAT: Nach list fehlt der ACL-Name.");
    } else if (keyword?.toLowerCase() === "pool") {
      report(6, "Dynamisches NAT mit Adresspool wird nicht unterstützt.", "warning");
      return;
    } else if (keyword?.toLowerCase() !== "interface") {
      report(6, "PAT: Nach dem ACL-Namen wird interface erwartet.");
    } else if (!outsideName) {
      report(7, "PAT: Das Outside-Interface fehlt oder ist ungültig.");
    } else if (overload?.toLowerCase() !== "overload") {
      report(8, "PAT: Nach dem Outside-Interface wird overload erwartet.");
    } else if (extra) {
      report(9, "PAT: Unerwartete Angabe nach overload.");
    } else {
      this.natSource.patRules.push({ aclName, outsideName, line: index });
      return;
    }
    // The parser already explains this command. Avoid a second "missing PAT" error.
    this.natSource.hasInvalidPat = true;
  }

  private roleId(role: "inside" | "outside"): string {
    return this.natSource.roles.find(entry => entry.role === role)?.interfaceId ?? "";
  }

  public buildPatProtocol(deviceId: string): PatProtocol | undefined {
    // H3.d models one PAT rule. Keep all source entries for subsequent comparisons.
    const rule = this.natSource.patRules[0];
    if (!rule) {
      return undefined;
    }
    return new PatProtocol(`${deviceId}:pat`, true, {
      aclName: rule.aclName,
      insideInterfaceId: this.roleId("inside"),
      outsideInterfaceId: `${deviceId}:${rule.outsideName}`
    });
  }

  public buildNatProtocol(deviceId: string): NatProtocol | undefined {
    // Inside/outside alone also occur with PAT. Only static mappings imply static NAT.
    if (!this.mappings.length) {
      return undefined;
    }
    return new NatProtocol(`${deviceId}:nat`, true, {
      insideInterfaceId: this.roleId("inside"),
      outsideInterfaceId: this.roleId("outside"),
      mappings: this.mappings
    });
  }

  public parseHeader(command: string, report: Report, index: number): boolean {
    if (!/^ip access-list extended(?: |$)/i.test(command)) {
      return false;
    }
    this.resetContext();
    const [, , , name, extra] = command.split(" ");
    if (!name) {
      report(3, "Nach ip access-list extended fehlt der ACL-Name.");
    } else if (extra) {
      report(4, "Unerwartete Angabe nach dem ACL-Namen.");
    } else {
      this.current = this.lists.get(name) ?? { name, rules: [] };
      this.lists.set(name, this.current);
      this.source(name).header ??= index;
    }
    return true;
  }

  public parseEntry(command: string, report: Report, index: number): boolean {
    if (!this.current) {
      return false;
    }
    if (/^remark(?: |$)/i.test(command)) {
      return true;
    }
    // Let the main parser handle section boundaries and global commands.
    if (/^(?:exit|end|interface|router|ip|hostname|line|banner|configure|vlan|spanning-tree|username|enable|no)(?: |$)/i.test(command)) {
      this.resetContext();
      return false;
    }
    const rule = parseRule(command.split(" "), report);
    if (rule) {
      this.current.rules.push(rule);
      this.source(this.current.name).rules.push(index);
    }
    return true;
  }

  public parseBinding(command: string, interfaceId: string | undefined, report: Report, index: number): boolean {
    if (!/^ip access-group(?: |$)/i.test(command)) {
      return false;
    }
    const [, , name, value, extra] = command.split(" ");
    const direction = value?.toLowerCase();
    if (!interfaceId) {
      report(1, "ip access-group benötigt einen Interface-Abschnitt.");
    } else if (!name || (!value && /^(in|out)$/i.test(name))) {
      report(2, "Nach ip access-group fehlt der ACL-Name.");
    } else if (direction !== "in" && direction !== "out") {
      report(3, "Ungültige oder fehlende ACL-Richtung. Erwartet: in oder out.");
    } else if (extra) {
      report(4, "Unerwartete Angabe nach der ACL-Richtung.");
    } else {
      this.source(name).bindings.push({ interfaceId, direction, line: index });
    }
    return true;
  }

  public buildProtocol(deviceId: string): AclProtocol | undefined {
    // Interface blocks can precede their ACL definitions.
    for (const [name, source] of this.sources) {
      const binding = source.bindings.at(-1);
      const acl = this.lists.get(name);
      if (acl && binding) {
        acl.binding = { interfaceId: binding.interfaceId, direction: binding.direction };
      }
    }
    return this.lists.size ? new AclProtocol(`${deviceId}:acl`, true, [...this.lists.values()]) : undefined;
  }
}
