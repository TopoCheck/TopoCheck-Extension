import * as assert from "assert";
import * as vscode from "vscode";
import { DeviceType } from "../../models";
import { parseCiscoConfig } from "../../parser";
import { validateConfiguration } from "../../validation/configValidator";

suite("Parser editor diagnostics", () => {
  test("highlights incorrect NAT roles and addresses in the original line", async () => {
    const document = await vscode.workspace.openTextDocument({
      language: "topocheck",
      content: ["hostname R1", "interface Gi0/0", " ip nat insde", "exit",
        "ip nat inside source static  10.0.0.300 203.0.113.1",
        "ip nat inside source static 10.0.0.1\t203.0.113.999"].join("\n")
    });
    const errors = validateConfiguration(document);
    assert.deepStrictEqual(errors.map(d => document.getText(d.range)), ["insde", "10.0.0.300", "203.0.113.999"]);
    assert.ok(errors.every(d => d.severity === vscode.DiagnosticSeverity.Error));
  });

  test("highlights only the malformed ACL wildcard in the original document", async () => {
    const document = await vscode.workspace.openTextDocument({
      language: "topocheck",
      content: "hostname R1\nip access-list extended LAN\n\tpermit  ip 10.0.0.0   0.0.0.999 any"
    });
    const diagnostics = validateConfiguration(document);
    assert.strictEqual(diagnostics.length, 1);
    assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Error);
    assert.strictEqual(document.getText(diagnostics[0].range), "0.0.0.999");
  });

  test("accepts abbreviations in the editor without obsolete regex errors", async () => {
    const document = await vscode.workspace.openTextDocument({
      language: "topocheck", content: "h R1\nint gi0/0\n ip add 192.0.2.1 255.255.255.0\n no shut"
    });
    assert.deepStrictEqual(validateConfiguration(document), []);
  });

  test("maps parser messages, one-based lines and severities exactly", async () => {
    const document = await vscode.workspace.openTextDocument({
      language: "topocheck", content: "hostname R1\ninterface Loopback0\n ip address bad mask\n unknown"
    });
    const options = { deviceId: document.uri.toString(), deviceType: DeviceType.Router };
    const expected = parseCiscoConfig(document.getText(), options).diagnostics;
    const actual = validateConfiguration(document, options);
    assert.strictEqual(actual.length, expected.length);
    actual.forEach((diagnostic, index) => {
      assert.strictEqual(diagnostic.message, expected[index].message);
      assert.strictEqual(diagnostic.range.start.line, expected[index].line - 1);
      assert.strictEqual(diagnostic.severity, expected[index].severity === "error" ?
        vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      assert.strictEqual(diagnostic.source, "TopoCheck Parser");
    });
  });

  test("uses the selected device type for switching configuration", async () => {
    const document = await vscode.workspace.openTextDocument({
      language: "topocheck", content: "h SW1\nvl 10\n na Clients\n!\nint fa0/1\n sw mo acc\n sw acc vl 10"
    });
    assert.deepStrictEqual(validateConfiguration(document, {
      deviceId: "sw1", deviceType: DeviceType.Switch
    }), []);
    assert.ok(validateConfiguration(document).some((item) => item.severity === vscode.DiagnosticSeverity.Error));
  });
});
