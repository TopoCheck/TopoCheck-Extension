import * as assert from "assert";
import { DeviceType } from "../../models";
import { AclProtocol } from "../../models/ciscoProtocols";
import { parseCiscoConfig } from "../../parser";

function parse(...commands: string[]) {
  return parseCiscoConfig(["hostname R1", ...commands].join("\n"),
    { deviceId: "r1", deviceType: DeviceType.Router });
}

suite("Cisco IOS IPv4 ACL parser", () => {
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
