import { NetworkProtocol } from "./networkProtocol";
import { ProtocolType } from "./protocolType";

export interface VlanConfiguration {
  vlanId: number;
  name?: string;
}

export class VlanProtocol extends NetworkProtocol {
  public readonly vlans: VlanConfiguration[] = [];
  public constructor(id: string) {
    super({ id, type: ProtocolType.Vlan });
  }
}

export interface StaticRouteConfiguration {
  destination: string;
  subnetMask: string;
  nextHop?: string;
  outgoingInterface?: string;
  administrativeDistance?: number;
}

export class StaticRouteProtocol extends NetworkProtocol {
  public readonly routes: StaticRouteConfiguration[] = [];
  public constructor(id: string) {
    super({ id, type: ProtocolType.StaticRoute });
  }
}

export interface DhcpPoolConfiguration {
  name: string;
  interfaceName: string;

  network: string;
  subnetMask: string;
  defaultRouter: string;

  dnsServer?: string;
  excludedAddresses?: string[];
}

export class DhcpProtocol extends NetworkProtocol {
  public readonly pools: DhcpPoolConfiguration[] = [];
  public constructor(id: string) {
    super({ id, type: ProtocolType.Dhcp });
  }
}

export interface OspfNetworkConfiguration {
  address: string;
  wildcardMask: string;
  area: string;
}

export interface OspfProcessConfiguration {
  processId: number;
  routerId?: string;
  networks: OspfNetworkConfiguration[];
  passiveInterfaceDefault: boolean;
  /** Explicit overrides of passive-interface default, keyed by interface name. */
  passiveInterfaces: Record<string, boolean>;
}

/** Multiple IOS processes share one H1c protocol type per device. */
export class OspfProtocol extends NetworkProtocol {
  public readonly processes: OspfProcessConfiguration[] = [];
  public constructor(id: string) {
    super({ id, type: ProtocolType.Ospf });
  }
}

export interface RipNetworkConfiguration {
  address: string;
}

export class RipProtocol extends NetworkProtocol {
    public readonly networks: RipNetworkConfiguration[] = [];
    public version: 1 | 2 = 2;
    public noAutoSummary = true;

    public constructor(id: string) {
        super({ id, type: ProtocolType.Rip });
    }
}

export interface Ipv4AclRule {
  action: "permit" | "deny";
  source: string;
  sourceWildcard: string;
  destination: string;
  destinationWildcard: string;
}

export interface Ipv4AclConfiguration {
  name: string;
  rules: Ipv4AclRule[];
  binding?: { interfaceId: string; direction: "in" | "out" };
}

export const MAX_IPV4_ACL_RULES = 1024;
export const MAX_IPV4_ACLS = 64;

export class AclProtocol extends NetworkProtocol {
  public constructor(id: string, enabled: boolean, public readonly configurations: Ipv4AclConfiguration[]) {
    super({ id, enabled, type: ProtocolType.Acl });
  }
}

export interface StaticNatMapping {
  localAddress: string;
  globalAddress: string;
}

export interface NatInterfaceRoles {
  insideInterfaceId: string;
  outsideInterfaceId: string;
}

export interface StaticNatConfiguration extends NatInterfaceRoles {
  mappings: StaticNatMapping[];
}

export interface PatConfiguration extends NatInterfaceRoles {
  aclName: string;
}

export const MAX_STATIC_NAT_MAPPINGS = 1024;

export class NatProtocol extends NetworkProtocol {
  public constructor(id: string, enabled: boolean, public readonly configuration: StaticNatConfiguration) {
    super({ id, enabled, type: ProtocolType.Nat });
  }
}

export class PatProtocol extends NetworkProtocol {
  public constructor(id: string, enabled: boolean, public readonly configuration: PatConfiguration) {
    super({ id, enabled, type: ProtocolType.Pat });
  }
}

export interface SwitchportConfiguration {
  mode?: "access" | "trunk";
  accessVlan?: number;
  nativeVlan?: number;
  /** Undefined means IOS default (all VLANs); [] means none. */
  allowedVlans?: number[];
  /** switchport nonegotiate: DTP ist abgeschaltet. */
  nonegotiate?: boolean;
}

/** LACP: active/passive, PAgP: desirable/auto, statisch: on. */
export type ChannelGroupMode = "active" | "passive" | "on" | "desirable" | "auto";

export interface ChannelGroupConfiguration {
  group: number;
  mode: ChannelGroupMode;
}

/** Spanning-Tree-Einstellungen eines einzelnen Ports. */
export interface PortSpanningTreeConfiguration {
  portfast?: boolean;
  bpduGuard?: boolean;
}

export type SpanningTreeMode = "pvst" | "rapid-pvst" | "mst";

/**
 * Globale Spanning-Tree-Konfiguration eines Switches.
 * mode undefined = kein "spanning-tree mode"-Befehl, IOS verwendet dann PVST+.
 */
export class SpanningTreeProtocol extends NetworkProtocol {
  public mode: SpanningTreeMode | undefined;
  /** spanning-tree vlan <liste> priority <wert>, je VLAN. */
  public readonly priorities: Record<number, number> = {};
  /** spanning-tree vlan <liste> root primary|secondary (IOS-Makro), je VLAN. */
  public readonly rootMacros: Record<number, "primary" | "secondary"> = {};
  /** spanning-tree portfast default: PortFast auf allen Access-Ports. */
  public portfastDefault = false;
  /** spanning-tree portfast bpduguard default: BPDU Guard auf allen PortFast-Ports. */
  public bpduGuardDefault = false;

  public constructor(id: string, mode?: SpanningTreeMode) {
    super({ id, type: mode === "rapid-pvst" ? ProtocolType.Rstp : ProtocolType.Stp });
    this.mode = mode;
  }
}

