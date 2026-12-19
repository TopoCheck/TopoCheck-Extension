import { DeviceType, InterfaceType, NetworkDevice, NetworkInterface } from "../models";
import { CiscoIosProtocolParser, isIpv4Mask, parseSwitchport } from "./ciscoIosProtocolParser";
import { expandCiscoCommand } from "./ciscoIosAbbreviations";
import { AclSource, CiscoIosSecurityParser, NatSource } from "./ciscoIosSecurityParser";
import { isValidIpv4Address } from "../models/ipv4";
import {
    DhcpProtocol, SpanningTreeProtocol
} from "../models/ciscoProtocols";
import {
  createSpanningTreeState, isGlobalSpanningTreeCommand, isInterfaceSwitchingCommand,
  parseGlobalSpanningTree, parseInterfaceSwitching
} from "./ciscoIosSwitchingParser";

export interface CiscoIosParserOptions {
  /** Stable identity supplied by the caller, independent of the hostname. */
  deviceId: string;
  deviceType: DeviceType;
}

export interface ParserDiagnostic {
  /** One-based source line number. */
  line: number;
  severity: "warning" | "error";
  message: string;
  /** Source command, when the diagnostic refers to a configuration line. */
  command?: string;
  /** Zero-based UTF-16 offsets in the original line, end exclusive. */
  span?: { start: number; end: number };
}

export interface CiscoIosParseResult {
  /** Undefined when no valid hostname was found. Other errors may leave partial data. */
  device: NetworkDevice | undefined;
  diagnostics: ParserDiagnostic[];
  aclSources?: ReadonlyMap<string, AclSource>;
  natSource?: NatSource;
}

/** Parse the supported IOS subset without depending on the VS Code runtime. */
export function parseCiscoConfig(
  text: string,
  options: CiscoIosParserOptions
): CiscoIosParseResult {
  const diagnostics: ParserDiagnostic[] = [];
  const interfaces = new Map<string, NetworkInterface>();
  let hostname: string | undefined;
  let currentLineContext: "console" | "vty" | undefined;

  const lineCredentials = {
      consolePassword: undefined as string | undefined,
      vtyPassword: undefined as string | undefined
  };
  let username: string | undefined;
  let bannerText: string | undefined;
  let enableSecret: string | undefined;
  let domainName: string | undefined;
  let noDomainLookup = false;
  let currentInterface: NetworkInterface | undefined;
  let currentDhcpPool: {
    name: string;
    network?: string;
    subnetMask?: string;
    defaultRouter?: string;
    dnsServer?: string;
  } | undefined;


const dhcpProtocol = new DhcpProtocol(`${options.deviceId}:dhcp`);
// DHCP-Pools werden zunächst gesammelt und später mit den Interfaces abgeglichen.
const pendingDhcpPools: {
    line: number;
    name: string;
    network: string;
    subnetMask: string;
    defaultRouter: string;
    dnsServer?: string;
    excludedAddresses: string[];
}[] = [];

  // Unsupported sections must not leak their child commands into a previous interface.
  let unsupportedSection = false;
  let banner: {
      delimiter: string;
      line: number;
      content: string[];
  } | undefined;  let lines: string[] = [];
  const report = (line: number, severity: ParserDiagnostic["severity"], message: string) => {
    diagnostics.push({ line, severity, message, command: lines[line - 1]?.trim() });
  };

  if (typeof text !== "string") {
    report(1, "error", "Der Konfigurationsinhalt muss als Text übergeben werden.");
    return { device: undefined, diagnostics };
  }
  lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  if (!options || typeof options.deviceId !== "string" || !options.deviceId.trim() ||
    !Object.values(DeviceType).includes(options.deviceType)) {
    report(1, "error", "Eine nicht leere Geräte-ID und ein gültiger Gerätetyp sind erforderlich.");
    return { device: undefined, diagnostics };
  }
  if (lines.every((line) => !line.trim())) {
    report(1, "error", "Die Konfiguration ist leer.");
    return { device: undefined, diagnostics };
  }
  const protocolParser = new CiscoIosProtocolParser(options.deviceType, options.deviceId.trim());
  const spanningTree = createSpanningTreeState();
  const security = new CiscoIosSecurityParser();
  let pendingExcludedAddresses: string[] = [];
  const finishDhcpPool = (line: number): void => {
      if (!currentDhcpPool) {
          return;
      }

      if (
          currentDhcpPool.network &&
          currentDhcpPool.subnetMask &&
          currentDhcpPool.defaultRouter
      ) {
          pendingDhcpPools.push({
              line,
              name: currentDhcpPool.name,
              network: currentDhcpPool.network,
              subnetMask: currentDhcpPool.subnetMask,
              defaultRouter: currentDhcpPool.defaultRouter,
              dnsServer: currentDhcpPool.dnsServer,
              excludedAddresses: [...pendingExcludedAddresses]
          });
      } else {
          report(
              line,
              "error",
              `DHCP-Pool ${currentDhcpPool.name} ist unvollständig.`
          );
      }

      currentDhcpPool = undefined;
      pendingExcludedAddresses = [];
  }; 
  for (const [index, rawLine] of lines.entries()) {
    const line = index + 1;
    let command = rawLine.trim();
    // Globale Grundkonfiguration direkt erkennen
    if (command === "no ip domain-lookup") {
        security.resetContext();
        noDomainLookup = true;
        currentInterface = undefined;
        currentLineContext = undefined;
        protocolParser.resetContext();
        unsupportedSection = false;
        continue;
    }
    if (banner) {
        const delimiterIndex = rawLine.indexOf(banner.delimiter);

        if (delimiterIndex >= 0) {
            banner.content.push(rawLine.slice(0, delimiterIndex));
            bannerText = banner.content.join("\n").trim();
            banner = undefined;
        } else {
            banner.content.push(rawLine);
        }

        continue;
    }
    if (!command) {
      continue;
    }
    if (command.startsWith("!")) {
      security.resetContext();
      protocolParser.resetContext();
      currentInterface = undefined;
      unsupportedSection = false;
      continue;
    }
    const expanded = expandCiscoCommand(command, currentInterface ? "interface" : protocolParser.context);
    console.log("Parser command:", command);
    if (expanded.error) {
      report(line, "error", expanded.error);
      // An ambiguous global header must not leave the preceding section active.
      if (!/^\s/.test(rawLine)) {
        security.resetContext();
        currentInterface = undefined;
        protocolParser.resetContext();
        unsupportedSection = true;
      }
      continue;
    }
    command = expanded.command;
    const reportSecurity = (tokenIndex: number, message: string, severity: ParserDiagnostic["severity"] = "error") => {
      const tokens = [...rawLine.matchAll(/\S+/g)];
      // Missing arguments have no range. Highlight the last available token.
      const token = tokens[Math.min(tokenIndex, tokens.length - 1)];
      diagnostics.push({ line, severity, message, command: rawLine.trim(),
        span: { start: token.index, end: token.index + token[0].length } });
    };
    if (security.parseEntry(command, reportSecurity, index)) {
      continue;
    }
    const isNat = options.deviceType === DeviceType.Router && /^ip nat(?: |$)/i.test(command);
    const globalNat = isNat && /^ip nat inside source(?: |$)/i.test(command);
    if (isNat) {
      security.parseNat(command, currentInterface?.id, reportSecurity, index);
      if (!globalNat) {
        continue;
      }
    }
    if (globalNat || (options.deviceType === DeviceType.Router && security.parseHeader(command, reportSecurity, index))) {
      finishDhcpPool(line);
      currentInterface = undefined;
      currentLineContext = undefined;
      protocolParser.resetContext();
      unsupportedSection = false;
      continue;
    }
    if (options.deviceType === DeviceType.Router &&
        security.parseBinding(command, currentInterface?.id, reportSecurity, index)) {
      continue;
    }
    if (command === "end") {
      break;
    }
    if (/^banner(?:\s|$)/.test(command)) {
        protocolParser.resetContext();
        currentInterface = undefined;
        currentLineContext = undefined;
        unsupportedSection = false;

        const match = /^banner\s+(\S+)\s+(\S)(.*)$/.exec(command);

        if (!match) {
            report(line, "error", "Ungültige Banner-Syntax.");
        } else {
            const delimiter = match[2];
            const content = match[3];

            const delimiterIndex = content.indexOf(delimiter);

            if (delimiterIndex >= 0) {
                bannerText = content.slice(0, delimiterIndex).trim();
            } else {
                banner = {
                    delimiter,
                    line,
                    content: [content]
                };
            }
        }

        continue;
    }

    // Line-Konfiguration
    const lineMatch = /^line (console 0|vty \d+ \d+)$/.exec(command);
    if (lineMatch) {
        currentInterface = undefined;
        protocolParser.resetContext();
        unsupportedSection = false;
    
        currentLineContext = lineMatch[1].startsWith("console")
          ? "console"
          : "vty";

        continue;
    }

    if (currentLineContext) {
        const passwordMatch = /^password (\S+)$/.exec(command);

        if (passwordMatch) {
            if (currentLineContext === "console") {
                lineCredentials.consolePassword = passwordMatch[1];
            } else {
                lineCredentials.vtyPassword = passwordMatch[1];
            }

            continue;
        }

        if (command === "login" || command === "login local") {
            continue;
        }

        if (command === "exit") {
            currentLineContext = undefined;
            continue;
        }
    }

    if (command === "exit" && currentDhcpPool) {
        finishDhcpPool(line);
        continue;
    }

    if (command === "exit" || command === "configure terminal") {
        protocolParser.resetContext();
        currentInterface = undefined;
        unsupportedSection = false;
        continue;
    }

    if (/^hostname(?:\s|$)/.test(command)) {
      protocolParser.resetContext();
      currentInterface = undefined;
      unsupportedSection = false;
      const match = /^hostname\s+([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(command);
      if (match) {
        hostname = match[1];
      } else {
        report(line, "error", "Erwartet: hostname <Name> mit Buchstaben, Ziffern, Punkt, Bindestrich oder Unterstrich.");
      }
      continue;
    }

    // Username erkennen
    const usernameMatch = /^username\s+(\S+)(?:\s+.*)?$/.exec(command);

    if (usernameMatch) {
        username = usernameMatch[1];
        currentInterface = undefined;
        currentLineContext = undefined;
        protocolParser.resetContext();
        unsupportedSection = false;
        continue;
    }

    const domainMatch = /^ip domain-name (\S+)$/.exec(command);

    if (domainMatch) {
        domainName = domainMatch[1];
        currentInterface = undefined;
        currentLineContext = undefined;
        continue;
    }

    const secretMatch = /^enable secret (\S+)$/.exec(command);

    if (secretMatch) {
        enableSecret = secretMatch[1];
        currentInterface = undefined;
        currentLineContext = undefined;
        continue;
    }


      // DHCP excluded-address
      const excludedAddressMatch =
          /^ip dhcp excluded-address (\S+)$/.exec(command);

      if (excludedAddressMatch) {
          const address = excludedAddressMatch[1];

          if (!isValidIpv4Address(address)) {
              report(line, "error", `Ungültige DHCP-Adresse: ${address}`);
              continue;
          }

          // Die Adresse wird später dem passenden Pool zugeordnet.
          pendingExcludedAddresses.push(address);
          continue;
      }

      // DHCP pool
const dhcpPoolMatch = /^ip dhcp pool (\S+)$/.exec(command);

if (dhcpPoolMatch) {
    // Vorherigen DHCP-Pool abschließen.
    if (currentDhcpPool) {
        finishDhcpPool(line);
    }

    currentInterface = undefined;
    protocolParser.resetContext();
    unsupportedSection = false;

    currentDhcpPool = {
        name: dhcpPoolMatch[1]
    };

    continue;
}

// DHCP pool commands
if (currentDhcpPool) {
    const networkMatch =
        /^network (\S+) (\S+)$/.exec(command);

    const routerMatch =
        /^default-router (\S+)$/.exec(command);

    const dnsMatch =
        /^dns-server (\S+)$/.exec(command);

    if (networkMatch) {
        currentDhcpPool.network = networkMatch[1];
        currentDhcpPool.subnetMask = networkMatch[2];
        continue;
    }

    if (routerMatch) {
        currentDhcpPool.defaultRouter = routerMatch[1];
        continue;
    }

    if (dnsMatch) {
        currentDhcpPool.dnsServer = dnsMatch[1];
        continue;
    }

    report(line, "warning", `Unbekannter DHCP-Befehl: ${command}`);
    continue;
}

    if (/^interface(?:\s|$)/.test(command)) {
      protocolParser.resetContext();
      currentInterface = undefined;
      unsupportedSection = true;
      const match = /^interface\s+(\S+)$/.exec(command);
      if (!match) {
        report(line, "error", "Expected: interface <name>; interface ranges are not supported.");
        continue;
      }
      const name = match[1];
      const type = interfaceType(name);
      if (type === undefined) {
        report(line, "warning", `Unsupported interface: ${name}.`);
        continue;
      }
      currentInterface = interfaces.get(name);
      if (!currentInterface) {
        currentInterface = new NetworkInterface({
          id: `${options.deviceId.trim()}:${name}`, name, type
        });
        interfaces.set(name, currentInterface);
      }
      unsupportedSection = false;
      continue;
    }

    // H4b: globale Spanning-Tree-Befehle beenden wie jeder globale Befehl den Interface-Abschnitt.
    if (isGlobalSpanningTreeCommand(command)) {
      protocolParser.resetContext();
      currentInterface = undefined;
      unsupportedSection = false;
      parseGlobalSpanningTree(command, spanningTree, options.deviceType,
        (severity, message) => report(line, severity, message));
      continue;
    }

    if (protocolParser.parse(command, /^\s/.test(rawLine),
      (severity, message) => report(line, severity, message))) {
      currentInterface = undefined;
      unsupportedSection = false;
      continue;
    }

    // Global unsupported sections and commands end the previous interface context.
    const interfaceCommand = isInterfaceSwitchingCommand(command) ||
      /^(?:description(?:\s|$)|(?:no\s+)?switchport(?:\s|$)|(?:no\s+)?shutdown(?:\s|$)|(?:no\s+)?ip\s+address(?:\s|$)|no\s+description$)/.test(command);
    if (!/^\s/.test(rawLine) && !interfaceCommand) {
      currentInterface = undefined;
      unsupportedSection = true;
    }
    if (unsupportedSection || !interfaceCommand) {
      report(line, "warning", `Unbekannter oder nicht unterstützter Befehl: ${command}`);
      continue;
    }
    if (!currentInterface) {
      report(line, "error", `Dieser Befehl benötigt einen gültigen Interface-Abschnitt: ${command}`);
      continue;
    }

    if (isInterfaceSwitchingCommand(command)) {
      parseInterfaceSwitching(command, currentInterface, options.deviceType,
        (severity, message) => report(line, severity, message));
    } else if (/^(?:no\s+)?switchport(?:\s|$)/.test(command)) {
      parseSwitchport(command, currentInterface, options.deviceType,
        (severity, message) => report(line, severity, message));
    } else if (/^description\s+\S/.test(command)) {
      currentInterface.description = command.replace(/^description\s+/, "");
    } else if (/^no\s+description$/.test(command)) {
      currentInterface.description = undefined;
    } else if (command === "shutdown") {
      currentInterface.disable();
    } else if (/^no\s+shutdown$/.test(command)) {
      currentInterface.enable();
    } else if (/^no\s+ip\s+address$/.test(command)) {
      currentInterface.clearIpConfiguration();
    } else {
      const match = /^ip\s+address\s+(\S+)\s+(\S+)$/.exec(command);
      if (!match) {
        const expected = /^description/.test(command) ? "description <Text>" :
          /shutdown/.test(command) ? "shutdown oder no shutdown" :
            "ip address <IPv4-Adresse> <Subnetzmaske> oder no ip address";
        report(line, "error", `Ungültige Interface-Syntax. Erwartet: ${expected}.`);
        continue;
      }
      if (!isIpv4Mask(match[2])) {
        report(line, "error", `Ungültige IPv4-Subnetzmaske: ${match[2]}. Die gesetzten Bits müssen zusammenhängend sein.`);
        continue;
      }
      try {
        currentInterface.setIpConfiguration(match[1], match[2]);
      } catch (error) {
        report(line, "error", error instanceof Error ? error.message : "Invalid IP configuration.");
      }
    }
  }

  // Letzten DHCP-Pool auch ohne expliziten exit-Befehl verarbeiten.
  if (currentDhcpPool) {
      finishDhcpPool(lines.length);
  }

  // Alle DHCP-Pools nach dem Einlesen der Interfaces zuordnen.
  for (const pool of pendingDhcpPools) {
      const matchingInterface = [...interfaces.values()].find((item) => {
          if (!item.ipAddress || !item.subnetMask) {
              return false;
          }

          const networkAddress = item.ipAddress
              .split(".")
              .map(Number)
              .map((part, index) =>
                  part & Number(pool.subnetMask.split(".")[index])
              )
              .join(".");

          return (
              networkAddress === pool.network &&
              item.ipAddress === pool.defaultRouter &&
              item.subnetMask === pool.subnetMask
          );
      });

      if (!matchingInterface) {
          report(
              pool.line,
              "error",
              `Kein passendes Interface für DHCP-Pool ${pool.name} gefunden.`
          );
      } else {
          dhcpProtocol.pools.push({
              name: pool.name,
              interfaceName: matchingInterface.name,
              network: pool.network,
              subnetMask: pool.subnetMask,
              defaultRouter: pool.defaultRouter,
              dnsServer: pool.dnsServer,
              excludedAddresses: pool.excludedAddresses
          });
      }
  }

  if (banner) {
    report(banner.line, "error", `Banner ist nicht abgeschlossen; Trennzeichen ${banner.delimiter} fehlt.`);
  }

  if (banner) {
    report(banner.line, "error", `Banner ist nicht abgeschlossen; Trennzeichen ${banner.delimiter} fehlt.`);
  }
  if (!hostname) {
    report(1, "error", "Kein gültiger hostname-Befehl gefunden; das Gerät kann nicht erstellt werden.");
    return { device: undefined, diagnostics };
  }
  const device = new NetworkDevice({
      id: options.deviceId,
      hostname,
      type: options.deviceType,
      domainName,
      username,
      enableSecret,
      consolePassword: lineCredentials.consolePassword,
      vtyPassword: lineCredentials.vtyPassword,
      banner: bannerText
  });
  for (const networkInterface of interfaces.values()) {
    device.addInterface(networkInterface);
  }
  for (const protocol of protocolParser.protocols) {
      device.addProtocol(protocol);
  }

  const acl = security.buildProtocol(options.deviceId.trim());
  if (acl) {
    device.addProtocol(acl);
  }
  const nat = security.buildNatProtocol(options.deviceId.trim());
  if (nat) {
    device.addProtocol(nat);
  }
  const pat = security.buildPatProtocol(options.deviceId.trim());
  if (pat) {
    device.addProtocol(pat);
  }
  if (dhcpProtocol.pools.length > 0) {
      device.addProtocol(dhcpProtocol);
  }

  if (spanningTree.seen) {
    const protocol = new SpanningTreeProtocol(`${options.deviceId.trim()}:spanning-tree`, spanningTree.mode);
    Object.assign(protocol.priorities, spanningTree.priorities);
    Object.assign(protocol.rootMacros, spanningTree.rootMacros);
    protocol.portfastDefault = spanningTree.portfastDefault;
    protocol.bpduGuardDefault = spanningTree.bpduGuardDefault;
    device.addProtocol(protocol);
  }

  return { device, diagnostics, aclSources: security.sources, natSource: security.natSource };
}

function interfaceType(name: string): InterfaceType | undefined {
  const types: [RegExp, InterfaceType][] = [
    [/^GigabitEthernet\d+(?:\/\d+)*(?:\.\d+)?$/, InterfaceType.GigabitEthernet],
    [/^FastEthernet\d+(?:\/\d+)*(?:\.\d+)?$/, InterfaceType.FastEthernet],
    [/^Ethernet\d+(?:\/\d+)*(?:\.\d+)?$/, InterfaceType.Ethernet],
    [/^Loopback\d+$/, InterfaceType.Loopback],
    [/^Vlan\d+$/, InterfaceType.Vlan],
    [/^Port-channel\d+$/, InterfaceType.PortChannel]
  ];
  return types.find(([pattern]) => pattern.test(name))?.[1];
}
