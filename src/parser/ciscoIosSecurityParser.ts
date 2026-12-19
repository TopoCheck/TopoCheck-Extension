import { AclProtocol, Ipv4AclConfiguration, Ipv4AclRule } from "../models/ciscoProtocols";
import { isValidIpv4Address } from "../models/ipv4";

function readAddress(tokens: string[]) {
  const first = tokens.shift()?.toLowerCase();
  if (first === "any") {
    return { address: "any", wildcard: "" };
  }
  const address = first === "host" ? tokens.shift() : first;
  const wildcard = first === "host" ? "" : tokens.shift();
  if (!address || !isValidIpv4Address(address) || wildcard === undefined ||
      (wildcard !== "" && !isValidIpv4Address(wildcard))) {
    return undefined;
  }
  return { address, wildcard };
}

function parseRule(command: string): Ipv4AclRule | undefined {
  const tokens = command.split(/\s+/);
  const action = tokens.shift()?.toLowerCase();
  if ((action !== "permit" && action !== "deny") || tokens.shift()?.toLowerCase() !== "ip") {
    return undefined;
  }
  const source = readAddress(tokens);
  const destination = readAddress(tokens);
  if (!source || !destination || tokens.length) {
    return undefined;
  }
  return {
    action, source: source.address, sourceWildcard: source.wildcard,
    destination: destination.address, destinationWildcard: destination.wildcard
  };
}

/** Named extended IPv4 ACLs supported by the H3.d generator. */
export class CiscoIosSecurityParser {
  private readonly lists = new Map<string, Ipv4AclConfiguration>();
  private readonly bindings = new Map<string, NonNullable<Ipv4AclConfiguration["binding"]>>();
  private current?: Ipv4AclConfiguration;

  public resetContext(): void {
    this.current = undefined;
  }

  public startAcl(name: string): void {
    this.current = this.lists.get(name) ?? { name, rules: [] };
    this.lists.set(name, this.current);
  }

  public parseEntry(command: string): boolean {
    if (!this.current) {
      return false;
    }
    if (/^remark(?:\s|$)/i.test(command)) {
      return true;
    }
    const rule = parseRule(command);
    if (!rule) {
      return false;
    }
    this.current.rules.push(rule);
    return true;
  }

  public parseBinding(command: string, interfaceId: string): boolean {
    const match = /^ip access-group (\S+) (in|out)$/i.exec(command);
    if (!match) {
      return false;
    }
    const direction = match[2].toLowerCase() === "in" ? "in" : "out";
    this.bindings.set(match[1], { interfaceId, direction });
    return true;
  }

  public buildProtocol(deviceId: string): AclProtocol | undefined {
    // Interface blocks can precede their ACL definitions.
    for (const [name, binding] of this.bindings) {
      const acl = this.lists.get(name);
      if (acl) {
        acl.binding = binding;
      }
    }
    return this.lists.size ? new AclProtocol(`${deviceId}:acl`, true, [...this.lists.values()]) : undefined;
  }
}
