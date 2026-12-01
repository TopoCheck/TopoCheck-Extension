/** Supported network interface categories. */
export enum InterfaceType {
  Ethernet = "ethernet",
  GigabitEthernet = "gigabit-ethernet",
  FastEthernet = "fast-ethernet",
  Loopback = "loopback",
  Vlan = "vlan",
  /** Logisches EtherChannel-Interface (interface Port-channel<n>). */
  PortChannel = "port-channel"
}
