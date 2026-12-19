import * as vscode from "vscode";
import { DeviceType, NatProtocol, NetworkDevice, PatProtocol, StaticNatMapping } from "../models";
import type { NatSource } from "../parser/ciscoIosSecurityParser";

type Report = (line: number, message: string, address?: "local" | "global") => void;

function staticNat(device: NetworkDevice) {
  const protocol = device.protocols.find(p => p instanceof NatProtocol);
  return protocol instanceof NatProtocol && protocol.enabled ? protocol.configuration : undefined;
}

function compareMappings(expected: StaticNatMapping[], actual: StaticNatMapping[], lines: number[],
  anchor: number, report: Report): void {
  const byLocal = new Map(expected.map(rule => [rule.localAddress, rule]));
  const byGlobal = new Map(expected.map(rule => [rule.globalAddress, rule]));
  const missing = new Set(expected);
  const localSeen = new Map<string, string>();
  const globalSeen = new Map<string, string>();
  const unmatched = new Set<number>();

  // Process exact matches first so a conflict always highlights the incorrect line.
  const exact: number[] = [];
  actual.forEach(({ localAddress, globalAddress }, index) => {
    const rule = byLocal.get(localAddress);
    if (rule?.globalAddress === globalAddress) {
      missing.delete(rule);
      exact.push(index);
    } else {
      unmatched.add(index);
    }
  });
  for (const index of [...exact, ...unmatched]) {
    const { localAddress: local, globalAddress: global } = actual[index];
    const line = lines[index] ?? anchor;
    const previousGlobal = localSeen.get(local);
    const previousLocal = globalSeen.get(global);
    if (previousGlobal === global) {
      report(line, `Doppelte NAT-Regel: ${local} → ${global}.`);
      unmatched.delete(index);
      continue;
    }
    if (previousGlobal) {
      report(line, `Widersprüchliche Zuordnung: ${local} wird auf ${previousGlobal} und ${global} übersetzt.`);
    }
    if (previousLocal) {
      report(line, `Widersprüchliche Zuordnung: ${global} ist für ${previousLocal} und ${local} eingetragen.`);
    }
    localSeen.set(local, global);
    globalSeen.set(global, local);
  }

  // Prefer the local address as the identity of a mapping, then try the global one.
  for (const index of unmatched) {
    const { localAddress } = actual[index];
    const rule = byLocal.get(localAddress);
    if (rule && missing.delete(rule)) {
      unmatched.delete(index);
      report(lines[index] ?? anchor, `Falsche globale Adresse für ${localAddress}. Erwartet: ${rule.globalAddress}.`, "global");
    }
  }
  for (const index of unmatched) {
    const { localAddress, globalAddress } = actual[index];
    const rule = byGlobal.get(globalAddress);
    if (rule && missing.delete(rule)) {
      report(lines[index] ?? anchor, `Falsche lokale Adresse für ${globalAddress}. Erwartet: ${rule.localAddress}.`, "local");
    } else if (!rule && !byLocal.has(localAddress)) {
      report(lines[index] ?? anchor, `Zusätzliche NAT-Regel: ${localAddress} → ${globalAddress}.`);
    }
  }
  for (const rule of missing) {
    report(anchor, `NAT-Regel fehlt: ip nat inside source static ${rule.localAddress} ${rule.globalAddress}`);
  }
}

function compareRoles(expected: NetworkDevice, actual: NetworkDevice, roles: NatSource["roles"],
  anchor: number, report: Report): void {
  const nat = staticNat(expected);
  const pat = expected.protocols.find(p => p instanceof PatProtocol);
  const shared = pat instanceof PatProtocol && pat.enabled ? pat.configuration : undefined;
  const wanted = new Map<string, string>();
  const seen = new Map<string, string>();
  for (const role of ["inside", "outside"] as const) {
    const key = role === "inside" ? "insideInterfaceId" : "outsideInterfaceId";
    if (nat) {
      const iface = expected.findInterface(nat[key]);
      if (iface) {
        wanted.set(iface.name, role);
      }
    }
  }
  for (const { role, interfaceId, line } of roles) {
    const name = actual.findInterface(interfaceId)?.name ?? interfaceId;
    const previous = seen.get(name);
    if (previous && previous !== role) {
      report(line, `Widersprüchliche NAT-Rollen: ${name} ist gleichzeitig inside und outside.`);
      continue;
    }
    seen.set(name, role);
    const required = wanted.get(name);
    if (required && required !== role) {
      report(line, `Falsche NAT-Rolle auf ${name}: ${role}. Erwartet: ip nat ${required}.`);
    } else if (!required) {
      // PAT can use a separate interface with the same role.
      const patId = role === "inside" ? shared?.insideInterfaceId : shared?.outsideInterfaceId;
      if ((!patId || expected.findInterface(patId)?.name !== name) && (nat || !shared)) {
        report(line, `Unerwartete NAT-Rolle auf ${name}: ip nat ${role}.`);
      }
    }
  }
  for (const [name, role] of wanted) {
    if (!seen.has(name)) {
      report(anchor, `Auf ${name} fehlt „ip nat ${role}“.`);
    }
  }
}

export function compareNatConfiguration(
  document: vscode.TextDocument, expected: NetworkDevice, actual: NetworkDevice, source?: NatSource
): vscode.Diagnostic[] {
  if (expected.type !== DeviceType.Router) {
    return [];
  }
  const diagnostics: vscode.Diagnostic[] = [];
  const nat = staticNat(actual);
  const roles = source?.roles ?? [];
  if (!source && nat) {
    if (nat.insideInterfaceId) {
      roles.push({ role: "inside", interfaceId: nat.insideInterfaceId, line: 0 });
    }
    if (nat.outsideInterfaceId) {
      roles.push({ role: "outside", interfaceId: nat.outsideInterfaceId, line: 0 });
    }
  }
  const lines = source?.mappingLines ?? [];
  const anchor = lines[0] ?? roles[0]?.line ?? 0;
  const report: Report = (index, message, address) => {
    const line = document.lineAt(index);
    const token = address && [...line.text.matchAll(/\S+/g)][address === "local" ? 5 : 6];
    const range = token
      ? new vscode.Range(index, token.index, index, token.index + token[0].length) : line.range;
    const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = "TopoCheck NAT";
    diagnostics.push(diagnostic);
  };
  compareMappings(staticNat(expected)?.mappings ?? [], nat?.mappings ?? [], lines, anchor, report);
  compareRoles(expected, actual, roles, anchor, report);
  return diagnostics;
}
