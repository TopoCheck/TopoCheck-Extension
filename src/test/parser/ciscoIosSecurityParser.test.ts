import * as assert from "assert";
import { DeviceType } from "../../models";
import { AclProtocol, NatProtocol, PatProtocol } from "../../models/ciscoProtocols";
import { parseCiscoConfig } from "../../parser";

function parse(...commands: string[]) {
  return parseCiscoConfig(["hostname R1", ...commands].join("\n"),
    { deviceId: "r1", deviceType: DeviceType.Router });
}

suite("Cisco IOS interface-based PAT parser", () => {
  const prefix = "ip nat inside source list";

  test("preserves ACL case and the explicit outside reference alongside static NAT", () => {
    const result = parse("interface Gi0/0", " ip nat inside", "interface Gi0/1", " ip nat outside",
      "ip nat inside source static 10.0.0.1 203.0.113.1",
      "IP NAT INSIDE SOURCE LIST Lab_Net INTERFACE Gi0/2 OVERLOAD");
    assert.deepStrictEqual(result.diagnostics, []);
    const pat = result.device?.protocols.find(p => p instanceof PatProtocol);
    const nat = result.device?.protocols.find(p => p instanceof NatProtocol);
    assert.ok(pat instanceof PatProtocol && pat.enabled);
    assert.ok(nat instanceof NatProtocol);
    assert.strictEqual(nat.configuration.outsideInterfaceId, "r1:GigabitEthernet0/1");
    assert.deepStrictEqual(pat.configuration, {
      aclName: "Lab_Net", insideInterfaceId: "r1:GigabitEthernet0/0", outsideInterfaceId: "r1:GigabitEthernet0/2"
    });
  });

  test("rejects incomplete commands and extra tokens without creating a PAT protocol", () => {
    const suffixes = ["", " interface Gi0/1 overload", " LAN", " LAN interface",
      " LAN interface bad overload", " LAN interface Gi0/1", " LAN interface Gi0/1 overloadd",
      " LAN interface Gi0/1 overload extra"];
    const result = parse(...suffixes.map(suffix => prefix + suffix));
    assert.deepStrictEqual(result.diagnostics.map(d => d.line), suffixes.map((_, i) => i + 2));
    assert.ok(result.diagnostics.every(d => d.severity === "error" && d.span));
    assert.ok(!result.device?.protocols.some(p => p instanceof PatProtocol));
  });

  test("recovers after missing overload and distinguishes unsupported pools", () => {
    const result = parse(prefix + " LAN interface Gi0/1", prefix + " LAN pool PUBLIC overload",
      prefix + " LAN interface Gi0/1 overload");
    assert.deepStrictEqual(result.diagnostics.map(d => d.severity), ["error", "warning"]);
    assert.match(result.diagnostics[0].message, /overload/);
    assert.deepStrictEqual(result.natSource?.patRules, [{ aclName: "LAN", outsideName: "GigabitEthernet0/1", line: 3 }]);
  });
});

suite("Cisco IOS static NAT parser", () => {
  test("reads interface roles before multiple mappings and exits interface mode", () => {
    const result = parse("interface Gi0/0", " IP NAT INSIDE", " no shutdown",
      "interface Gi0/1", " ip nat outside",
      "ip nat inside source static 10.0.0.1 203.0.113.1",
      "ip nat inside source static 10.0.0.2 203.0.113.2", "ip nat inside");
    assert.deepStrictEqual(result.diagnostics.map(d => d.line), [9]);
    assert.match(result.diagnostics[0].message, /Interface/);
    const nat = result.device?.protocols.find(p => p instanceof NatProtocol);
    assert.ok(nat instanceof NatProtocol && nat.enabled);
    assert.deepStrictEqual(nat.configuration, {
      insideInterfaceId: "r1:GigabitEthernet0/0", outsideInterfaceId: "r1:GigabitEthernet0/1",
      mappings: [
        { localAddress: "10.0.0.1", globalAddress: "203.0.113.1" },
        { localAddress: "10.0.0.2", globalAddress: "203.0.113.2" }
      ]
    });
    assert.deepStrictEqual(result.natSource?.mappingLines, [6, 7]);
  });

  test("rejects malformed entries and recovers at the next valid mapping", () => {
    const prefix = "ip nat inside source static";
    const result = parse("interface Gi0/0", "ip nat insde", "ip nat outside extra",
      "ip nat inside source", prefix, prefix + " 10.0.0.999 203.0.113.1",
      prefix + " 10.0.0.1", prefix + " 10.0.0.1 bad",
      prefix + " 10.0.0.1 203.0.113.1 extra", prefix + " 10.0.0.2 203.0.113.2");
    assert.deepStrictEqual(result.diagnostics.map(d => d.line), [3, 4, 5, 6, 7, 8, 9, 10]);
    assert.ok(result.diagnostics.every(d => d.severity === "error" && d.span));
    const nat = result.device?.protocols.find(p => p instanceof NatProtocol);
    assert.ok(nat instanceof NatProtocol);
    assert.deepStrictEqual(nat.configuration.mappings, [{ localAddress: "10.0.0.2", globalAddress: "203.0.113.2" }]);
  });

  test("keeps roles without interpreting PAT as static NAT", () => {
    const result = parse("interface Gi0/0", "ip nat inside", "interface Gi0/1", "ip nat outside",
      "ip nat inside source list LAN interface Gi0/1 overload");
    assert.strictEqual(result.natSource?.roles.length, 2);
    assert.ok(!result.device?.protocols.some(p => p instanceof NatProtocol));
    assert.ok(!result.diagnostics.some(d => d.severity === "error"));
  });
});

suite("Cisco IOS IPv4 ACL parser", () => {
  test("locates invalid ACL tokens and keeps valid rules after errors", () => {
    const commands = [
      "ip access-list extended", "ip access-list extended LAN",
      " permitt ip any any", "\tpermit   ip host 300.1.1.1 any",
      " deny ip 10.0.0.0 0.0.0.999 any", "deny ip any", "permit ip any host bad",
      "permit ip any any extra", "deny ip any any", "exit",
      "interface Gi0/0", " ip access-group LAN wrong", " ip access-group LAN"
    ];
    const result = parse(...commands);
    assert.deepStrictEqual(result.diagnostics.map(({ line, severity, span }) => {
      assert.strictEqual(severity, "error");
      assert.ok(span);
      return [line, commands[line - 2].slice(span.start, span.end)];
    }), [[2, "extended"], [4, "permitt"], [5, "300.1.1.1"], [6, "0.0.0.999"],
      [7, "any"], [8, "bad"], [9, "extra"], [13, "wrong"], [14, "LAN"]]);
    const acl = result.device?.protocols.find(p => p instanceof AclProtocol);
    assert.ok(acl instanceof AclProtocol);
    assert.strictEqual(acl.configurations[0].rules.length, 1);
    assert.strictEqual(acl.configurations[0].binding, undefined);
  });

  test("reads ordered rules and resolves bindings before and after ACL definitions", () => {
    const result = parse(
      "interface Gi0/0", " ip access-group Lan in", " exit",
      "ip access-list extended Lan",
      " permit ip 192.168.10.0 0.0.0.255 host 10.0.0.1",
      " deny ip any any", " exit",
      "ip access-list extended WAN", " permit ip host 10.0.0.1 any", "!",
      "interface Gi0/1", " ip access-group WAN out", "end"
    );
    assert.deepStrictEqual(result.diagnostics, []);
    const acl = result.device?.protocols.find(p => p instanceof AclProtocol);
    assert.ok(acl instanceof AclProtocol && acl.enabled);
    assert.deepStrictEqual(acl.configurations, [
      { name: "Lan", binding: { interfaceId: "r1:GigabitEthernet0/0", direction: "in" },
        rules: [
          { action: "permit", source: "192.168.10.0", sourceWildcard: "0.0.0.255",
            destination: "10.0.0.1", destinationWildcard: "" },
          { action: "deny", source: "any", sourceWildcard: "", destination: "any", destinationWildcard: "" }
        ] },
      { name: "WAN", binding: { interfaceId: "r1:GigabitEthernet0/1", direction: "out" },
        rules: [{ action: "permit", source: "10.0.0.1", sourceWildcard: "",
          destination: "any", destinationWildcard: "" }] }
    ]);
  });

  test("reopens named lists without absorbing rules outside ACL mode", () => {
    const result = parse("ip access-list extended A", "permit ip any any", "exit",
      "deny ip any any", "IP ACCESS-LIST EXTENDED A", " DENY IP ANY 10.0.0.0 0.255.255.255",
      "!", " permit ip any any", "interface Gi0/1", " permit ip any any");
    const acl = result.device?.protocols.find(p => p instanceof AclProtocol);
    assert.ok(acl instanceof AclProtocol);
    assert.strictEqual(acl.configurations.length, 1);
    assert.deepStrictEqual(acl.configurations[0].rules.map(rule => rule.action), ["permit", "deny"]);
    assert.strictEqual(acl.configurations[0].rules[1].destinationWildcard, "0.255.255.255");
    assert.deepStrictEqual(result.diagnostics.map(item => item.line), [5, 9, 11]);
  });
});
