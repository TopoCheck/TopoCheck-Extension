import * as vscode from "vscode";
import { DeviceType, NetworkDevice } from "../models";
import { AclProtocol, Ipv4AclRule } from "../models/ciscoProtocols";
import type { AclSource } from "../parser/ciscoIosSecurityParser";

function activeLists(device: NetworkDevice) {
  const protocol = device.protocols.find(p => p instanceof AclProtocol);
  return new Map(protocol instanceof AclProtocol && protocol.enabled
    ? protocol.configurations.map(acl => [acl.name, acl]) : []);
}

// Ignore address bits masked by a wildcard. A zero wildcard matches exactly one host.
function address(value: string, wildcard: string): string {
  if (value === "any" || wildcard === "255.255.255.255") {
    return "any";
  }
  if (!wildcard || wildcard === "0.0.0.0") {
    return `host ${value}`;
  }
  const mask = wildcard.split(".").map(Number);
  const network = value.split(".").map((part, i) => Number(part) & ~mask[i]).join(".");
  return `${network} ${wildcard}`;
}

function ruleText(rule: Ipv4AclRule): string {
  return [rule.action, "ip", address(rule.source, rule.sourceWildcard),
    address(rule.destination, rule.destinationWildcard)].join(" ");
}

type Report = (line: number, message: string) => void;

function compareRules(expected: Ipv4AclRule[], actual: Ipv4AclRule[], source: AclSource | undefined, report: Report) {
  const wanted = expected.map(ruleText);
  const found = actual.map(ruleText);
  const header = source?.header ?? 0;
  const line = (index: number) => source?.rules[index] ?? header;

  // Match each occurrence once. An insertion must not shift all subsequent diagnostics.
  const positions = new Map<string, number[]>();
  for (let i = wanted.length - 1; i >= 0; i--) {
    const indices = positions.get(wanted[i]) ?? [];
    indices.push(i);
    positions.set(wanted[i], indices);
  }
  const missing = new Set(wanted.keys());
  const extra: number[] = [];
  let previous = -1;
  found.forEach((rule, index) => {
    const target = positions.get(rule)?.pop();
    if (target === undefined) {
      extra.push(index);
      return;
    }
    missing.delete(target);
    if (target < previous) {
      report(line(index), `Falsche Reihenfolge. „${rule}“ muss vor „${wanted[previous]}“ stehen.`);
    }
    previous = Math.max(previous, target);
  });

  // Only call a rule a replacement when it occupies the missing rule's position.
  for (const index of extra) {
    if (missing.delete(index)) {
      report(line(index), `Regel ${index + 1} weicht ab. Erwartet: „${wanted[index]}“.`);
    } else {
      report(line(index), `Zusätzliche Regel „${found[index]}“.`);
    }
  }
  for (const index of missing) {
    report(header, `Regel ${index + 1} fehlt: „${wanted[index]}“.`);
  }
}

export function compareAclConfiguration(
  document: vscode.TextDocument, expected: NetworkDevice, actual: NetworkDevice,
  sources: ReadonlyMap<string, AclSource> = new Map()
): vscode.Diagnostic[] {
  if (expected.type !== DeviceType.Router) {
    return [];
  }
  const diagnostics: vscode.Diagnostic[] = [];
  const wanted = activeLists(expected);
  const found = activeLists(actual);
  for (const name of new Set([...wanted.keys(), ...found.keys(), ...sources.keys()])) {
    const source = sources.get(name);
    const report: Report = (line, message) => {
      const diagnostic = new vscode.Diagnostic(document.lineAt(line).range,
        `ACL „${name}“: ${message}`, vscode.DiagnosticSeverity.Error);
      diagnostic.source = "TopoCheck ACL";
      diagnostics.push(diagnostic);
    };
    const acl = wanted.get(name);
    const parsed = found.get(name);
    if (!parsed) {
      report(source?.bindings[0]?.line ?? 0, acl ? "Die erwartete ACL fehlt." : "Die referenzierte ACL ist nicht definiert.");
      continue;
    }
    if (!acl) {
      report(source?.header ?? 0, "Diese ACL ist in der Topologie nicht vorgesehen.");
      continue;
    }
    compareRules(acl.rules, parsed.rules, source, report);

    // Saved interfaces have persistent IDs, parsed interfaces use deviceId:name.
    const expectedBinding = acl.binding;
    const iface = expectedBinding && expected.findInterface(expectedBinding.interfaceId);
    const bindings = source?.bindings ?? (parsed.binding ? [{ ...parsed.binding, line: 0 }] : []);
    if (expectedBinding && !iface) {
      report(source?.header ?? 0, "Das zugeordnete Interface fehlt in der Topologie.");
      continue;
    }
    if (expectedBinding && iface && !bindings.length) {
      report(source?.header ?? 0, `Auf ${iface.name} fehlt „ip access-group ${name} ${expectedBinding.direction}“.`);
    }
    let matched = false;
    for (const binding of bindings) {
      const actualName = actual.findInterface(binding.interfaceId)?.name ?? binding.interfaceId;
      if (!expectedBinding || !iface || matched) {
        report(binding.line, `Zusätzliche Zuordnung auf ${actualName} (${binding.direction}).`);
      } else if (actualName !== iface.name || binding.direction !== expectedBinding.direction) {
        report(binding.line, `Falsche Zuordnung auf ${actualName} (${binding.direction}). Erwartet: ${iface.name} (${expectedBinding.direction}).`);
      } else {
        matched = true;
      }
    }
  }
  return diagnostics;
}
