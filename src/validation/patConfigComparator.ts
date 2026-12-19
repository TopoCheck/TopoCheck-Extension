import * as vscode from "vscode";
import { AclProtocol, DeviceType, NetworkDevice, PatProtocol } from "../models";
import type { NatSource } from "../parser/ciscoIosSecurityParser";

function activePat(device: NetworkDevice) {
  const pat = device.protocols.find(p => p instanceof PatProtocol);
  return pat instanceof PatProtocol && pat.enabled ? pat.configuration : undefined;
}

/** Compare PAT references. The parser checks overload and the NAT comparator checks shared roles. */
export function comparePatConfiguration(
  document: vscode.TextDocument, expected: NetworkDevice, actual: NetworkDevice, source?: NatSource
): vscode.Diagnostic[] {
  if (expected.type !== DeviceType.Router) {
    return [];
  }
  const diagnostics: vscode.Diagnostic[] = [];
  const report = (index: number, message: string, field?: "acl" | "interface") => {
    const line = document.lineAt(index);
    const token = field && [...line.text.matchAll(/\S+/g)][field === "acl" ? 5 : 7];
    const range = token
      ? new vscode.Range(index, token.index, index, token.index + token[0].length) : line.range;
    const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = "TopoCheck PAT";
    diagnostics.push(diagnostic);
  };

  const wanted = activePat(expected);
  const parsed = activePat(actual);
  const rules = source?.patRules ?? (parsed ? [{
    aclName: parsed.aclName,
    outsideName: actual.findInterface(parsed.outsideInterfaceId)?.name ?? parsed.outsideInterfaceId,
    line: 0
  }] : []);
  if (!wanted) {
    for (const rule of rules) {
      report(rule.line, "Diese PAT-Regel ist in der Topologie nicht vorgesehen.");
    }
    return diagnostics;
  }

  const outside = expected.findInterface(wanted.outsideInterfaceId);
  const anchor = source?.roles.find(entry => entry.role === "outside")?.line ?? source?.roles[0]?.line ?? 0;
  if (!outside) {
    report(anchor, "Das für PAT gespeicherte Outside-Interface fehlt in der Topologie.");
    return diagnostics;
  }
  if (!rules.length) {
    if (!source?.hasInvalidPat) {
      report(anchor, `PAT-Regel fehlt: ip nat inside source list ${wanted.aclName} interface ${outside.name} overload`);
    }
    return diagnostics;
  }

  // Prefer the expected rule even when an extra command precedes it.
  const selected = rules.find(rule => rule.aclName === wanted.aclName && rule.outsideName === outside.name) ?? rules[0];
  const acl = actual.protocols.find(p => p instanceof AclProtocol);
  const names = new Set(acl instanceof AclProtocol && acl.enabled ? acl.configurations.map(list => list.name) : []);
  for (const rule of rules) {
    if (rule !== selected) {
      const duplicate = rule.aclName === selected.aclName && rule.outsideName === selected.outsideName;
      report(rule.line, duplicate ? "Doppelte PAT-Regel." : "Zusätzliche PAT-Regel.");
      continue;
    }
    if (!names.has(rule.aclName)) {
      const hint = rule.aclName === wanted.aclName ? "" : ` Erwartet: „${wanted.aclName}“.`;
      report(rule.line, `Die von PAT referenzierte ACL „${rule.aclName}“ ist nicht definiert.${hint}`, "acl");
    } else if (rule.aclName !== wanted.aclName) {
      report(rule.line, `Falsche PAT-ACL „${rule.aclName}“. Erwartet: „${wanted.aclName}“.`, "acl");
    }
    if (rule.outsideName !== outside.name) {
      report(rule.line, `Falsches PAT-Outside-Interface ${rule.outsideName}. Erwartet: ${outside.name}.`, "interface");
    }
  }
  return diagnostics;
}
