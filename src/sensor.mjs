// Device structure adapted from the Apache-2.0 Matter.js sensor example; see NOTICE.md.
// Modified for weather polling, protected local control and configurable deployment metadata.
import { Endpoint, Environment, Logger, ServerNode } from '@matter/main';
import { TemperatureSensorDevice } from '@matter/main/devices/temperature-sensor';
import { DeviceTypeId, VendorId } from '@matter/main/types';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { loadState } from './state.mjs';
import { fahrenheitToMatter, MIN_MATTER, MAX_MATTER } from './temperature.mjs';
import { WeatherEngine, loadConfiguration } from './weather.mjs';
import { defaultSocket, serve } from './rpc.mjs';
import { deviceConfiguration, hexadecimalId } from './configuration.mjs';
import { createLogger, observeMatter } from './diagnostics.mjs';

process.umask(0o077);
const stateDirectory = process.env.OTM_STATE_DIR ?? '/var/lib/outdoor-matter-sensor';
const socketPath = process.env.OTM_SOCKET_PATH ?? defaultSocket;
const networkInterface = process.env.OTM_INTERFACE ?? 'wlan0';
const matterPort = Number(process.env.OTM_PORT ?? 5540);
const log = createLogger();
let device;
let startupStage = 'configuration';

// The SDK normally prints onboarding credentials at NOTICE level. They are available only through sensorctl pairing.
Logger.level = 'warn';
Logger.format = 'plain';
Logger.facilityLevels = { Commissioning: 'error' };

let node;
let weather;
let stopControl;
let closing = false;
let matterDiagnostics;

async function shutdown(code) {
  if (closing) return;
  closing = true;
  log('service.stopping');
  const deadline = setTimeout(() => process.exit(1), 12000);
  deadline.unref();
  try {
    await stopControl?.();
    await weather?.close();
    await node?.close();
    log('service.stopped');
  } catch {
    log('service.shutdown_failed', {}, 'error');
    code = 1;
  } finally {
    matterDiagnostics?.close();
  }
  process.exitCode = code;
}

async function main() {
  device = deviceConfiguration();
  if (!Number.isInteger(matterPort) || matterPort < 1024 || matterPort > 65535) throw new Error('Invalid Matter port');
  if (!path.isAbsolute(stateDirectory) || !path.isAbsolute(socketPath)) throw new Error('State and socket paths must be absolute');
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  log('service.starting', { version, runtime: process.version, interface: networkInterface });
  startupStage = 'interface';
  if (!(os.networkInterfaces()[networkInterface]?.length)) throw new Error('Configured interface is not ready');
  startupStage = 'state';
  const stored = await loadState(stateDirectory);
  let sensor;
  let initialValue;
  startupStage = 'weather';
  const config = await loadConfiguration(process.env.OTM_CONFIG_PATH ?? '/etc/outdoor-matter-sensor/weather.json').catch(() => null);
  if (!config) log('weather.configuration_unavailable', {}, 'warn');
  weather = new WeatherEngine({ directory: stateDirectory, simulated: stored.reading, readingPath: stored.readingPath, config,
    diagnostic: log,
    publish: async value => {
      if (sensor) await sensor.set({ temperatureMeasurement: { measuredValue: value } });
      else initialValue = value;
    } });
  await weather.init();
  const env = Environment.default;
  env.vars.set('storage.path', path.join(stateDirectory, 'matter'));
  env.vars.set('mdns.networkInterface', networkInterface);
  startupStage = 'matter_create';
  node = await ServerNode.create({
    id: 'outdoor-temperature-test',
    network: { port: matterPort, ble: false, discoveryCapabilities: { onIpNetwork: true, ble: false } },
    productDescription: { name: device.deviceName, deviceType: DeviceTypeId(TemperatureSensorDevice.deviceType) },
    basicInformation: {
      vendorName: device.vendorName, vendorId: VendorId(device.vendorId), productId: device.productId,
      productName: device.deviceName, productLabel: device.deviceName, nodeLabel: device.deviceName,
      uniqueId: stored.identity.uniqueId.replaceAll('-', ''),
      serialNumber: `OTM-${stored.identity.uniqueId.replaceAll('-', '').slice(0, 24)}`,
      hardwareVersion: 1, hardwareVersionString: 'Pi4', softwareVersion: 2, softwareVersionString: '0.2.0',
    },
  });
  matterDiagnostics = observeMatter(node, log);
  sensor = new Endpoint(TemperatureSensorDevice, {
    id: 'outdoor-temperature',
    temperatureMeasurement: { measuredValue: initialValue, minMeasuredValue: MIN_MATTER, maxMeasuredValue: MAX_MATTER },
  });
  await node.add(sensor);
  startupStage = 'matter_start';
  await node.start();
  startupStage = 'control';
  stopControl = await serve(socketPath, async message => {
    if (closing) throw new Error('Sensor is stopping');
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Expected a control command');
    if (message.op === 'status') return {
      name: device.deviceName, ...weather.status(),
      online: node.lifecycle.isOnline, commissioned: node.lifecycle.isCommissioned,
      vendorId: hexadecimalId(device.vendorId), productId: hexadecimalId(device.productId), interface: networkInterface, port: matterPort,
      endpoint: sensor.number,
      diagnostics: matterDiagnostics.status(),
    };
    if (message.op === 'mode') return weather.setMode(message.value);
    if (message.op === 'pairing') {
      if (node.lifecycle.isCommissioned) throw new Error('Already commissioned; use Google Home to share the device with another controller');
      return { ...node.state.commissioning.pairingCodes, name: device.deviceName,
        vendorId: hexadecimalId(device.vendorId), productId: hexadecimalId(device.productId) };
    }
    if (message.op !== 'set-f' && message.op !== 'unavailable') throw new Error('Unknown control command');
    const value = message.op === 'unavailable' ? null : fahrenheitToMatter(message.value);
    const result = await weather.setSimulated(value);
    return result;
  });
  weather.start();
  log('service.ready');
}

process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
// Runtime failures also avoid Node's default dump of credential-bearing exceptions.
function runtimeFailure() {
  log('service.runtime_failed', {}, 'error');
  void shutdown(1);
}
process.on('uncaughtException', runtimeFailure);
process.on('unhandledRejection', runtimeFailure);

main().catch(async () => {
  log('service.startup_failed', { stage: startupStage }, 'error');
  await shutdown(1);
});
