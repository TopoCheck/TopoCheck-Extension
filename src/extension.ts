
import * as vscode from "vscode";
import * as path from "path";

import { validateConfiguration } from "./validation/configValidator";
import { compareRoutingConfiguration } from "./validation/routingConfigComparator";
import { compareBasicConfiguration } from "./validation/basicConfigComparator";
import { compareDhcpConfiguration } from "./validation/dhcpConfigComparator";
import { compareStaticRouteConfiguration } from "./validation/staticRouteComparator";
import { checkUnmappedSwitchConfiguration, compareSwitchingConfiguration, looksLikeSwitchConfig } from "./validation/switchingConfigComparator";
import { DeviceType } from "./models/deviceType";
import { parseCiscoConfig } from "./parser";

import { ModuleRegistry } from "./core/ModuleRegistry";
import { TopologyModule } from "./modules/topology/TopologyModule";
import { ConfigModule } from "./modules/config/ConfigModule";
import { DiagnosticsModule } from "./modules/diagnostics/DiagnosticsModule";
import { ExternalApiModule } from "./modules/external-api/ExternalApiModule";
import { ExampleModule } from "./example-module/ExampleModule";

export function activate(context: vscode.ExtensionContext): void {
  const registry = new ModuleRegistry();
  const topologyModule = new TopologyModule(context);

  registry.register(topologyModule);
  registry.register(new DiagnosticsModule());
  registry.register(new ExternalApiModule());
  registry.register(new ExampleModule());

  registry.initializeAll();

  const configModule = new ConfigModule(topologyModule.store);
  topologyModule.setConfigModule(configModule);

  context.subscriptions.push(topologyModule);

  const diagnostics =
    vscode.languages.createDiagnosticCollection("topocheck");

  context.subscriptions.push(diagnostics);

  function validateDocument(document: vscode.TextDocument): void {
    if (document.languageId !== "topocheck") {
      return;
    }

    diagnostics.set(document.uri, validateConfiguration(document));
  }

  /**
   * Findet das Topologie-Gerät, zu dem die geöffnete Konfigurationsdatei gehört.
   */
  async function findDeviceForDocument(
    document: vscode.TextDocument
  ): Promise<{ topologyId: string; deviceId: string } | undefined> {
    const currentPath = path.normalize(path.resolve(document.uri.fsPath));

    const topologies = await topologyModule.store.listTopologies();

    for (const topology of topologies) {
      for (const device of topology.devices) {
        const configuredPath = device.config?.filePath;

        if (!configuredPath) {
          continue;
        }

        const storedPath = path.normalize(path.resolve(configuredPath));

        if (
          process.platform === "win32"
            ? currentPath.toLowerCase() === storedPath.toLowerCase()
            : currentPath === storedPath
        ) {
          return {
            topologyId: topology.id,
            deviceId: device.id
          };
        }
      }
    }

    return undefined;
  }

  /**
   * Führt Syntaxprüfung und Soll-Ist-Vergleich aus.
   */
  async function validateCurrentConfiguration(
    document: vscode.TextDocument
  ): Promise<void> {
    if (document.languageId !== "topocheck") {
      vscode.window.showWarningMessage(
        "TopoCheck: Bitte öffne eine TopoCheck-Konfigurationsdatei."
      );
      return;
    }

    const matchingDevice = await findDeviceForDocument(document);

    // Wenn keine Zuordnung existiert, wird zumindest die Syntax geprüft.
    if (!matchingDevice) {
      // Ohne Zuordnung ist der Gerätetyp unbekannt: Switch-Dateien nicht als Router prüfen.
      if (looksLikeSwitchConfig(document.getText())) {
        diagnostics.set(document.uri, [
          ...validateConfiguration(document, { deviceId: document.uri.toString(), deviceType: DeviceType.Switch }),
          ...checkUnmappedSwitchConfiguration(document)
        ]);
      } else {
        validateDocument(document);
      }

      vscode.window.showWarningMessage(
        "TopoCheck: Kein zugehöriges Topologie-Gerät gefunden. Nur Syntax (und bei Switches die Plausibilität) wurde geprüft."
      );
      return;
    }

    const expectedDevice = await topologyModule.store.loadNetworkDevice(
      matchingDevice.topologyId,
      matchingDevice.deviceId
    );

    if (!expectedDevice) {
      validateDocument(document);

      vscode.window.showWarningMessage(
        "TopoCheck: Die Soll-Konfiguration des Geräts konnte nicht geladen werden."
      );
      return;
    }

    // Syntaxprüfung mit dem tatsächlichen Gerätetyp und der Geräte-ID.
    const syntaxDiagnostics = validateConfiguration(document, {
      deviceId: expectedDevice.id,
      deviceType: expectedDevice.type
    });

    // Tatsächliche Konfiguration einlesen.
    const parseResult = parseCiscoConfig(document.getText(), {
      deviceId: expectedDevice.id,
      deviceType: expectedDevice.type
    });

    const comparisonDiagnostics = parseResult.device
        ? [
            ...compareRoutingConfiguration(document, expectedDevice, parseResult.device),
            ...compareBasicConfiguration(document, expectedDevice, parseResult.device),
            ...compareDhcpConfiguration(document, expectedDevice, parseResult.device),
            ...compareStaticRouteConfiguration(document, expectedDevice, parseResult.device),
            // H4b: VLAN-, STP/RSTP- und EtherChannel-Prüfung gegen die H3b-Planung.
            ...(expectedDevice.type === DeviceType.Switch
              ? await compareSwitchingConfiguration(
                  document,
                  await topologyModule.store.loadTopology(matchingDevice.topologyId),
                  matchingDevice.deviceId,
                  parseResult.device
                )
              : [])
        ]
        : [];

    // Syntax- und Vergleichsfehler gemeinsam anzeigen.
    diagnostics.set(document.uri, [
      ...syntaxDiagnostics,
      ...comparisonDiagnostics
    ]);

    vscode.window.showInformationMessage(
      `TopoCheck: Prüfung abgeschlossen. ${syntaxDiagnostics.length} Syntaxfehler und ${comparisonDiagnostics.length} Vergleichsfehler gefunden.`
    );
  }

  const validateCommand = vscode.commands.registerCommand(
    "topocheck.validate",
    async () => {
      const editor = vscode.window.activeTextEditor;

      if (!editor) {
        vscode.window.showWarningMessage(
          "TopoCheck: Keine Konfigurationsdatei geöffnet."
        );
        return;
      }

      await validateCurrentConfiguration(editor.document);
    }
  );

  const openListener =
    vscode.workspace.onDidOpenTextDocument(document => {
      void validateCurrentConfiguration(document);
    });

  const changeListener =
    vscode.workspace.onDidChangeTextDocument(event => {
      void validateCurrentConfiguration(event.document);
    });

  const closeListener =
    vscode.workspace.onDidCloseTextDocument(document =>
      diagnostics.delete(document.uri)
    );

  if (vscode.window.activeTextEditor) {
    validateDocument(vscode.window.activeTextEditor.document);
  }

  context.subscriptions.push(
    validateCommand,
    openListener,
    changeListener,
    closeListener
  );
}

export function deactivate(): void { }
