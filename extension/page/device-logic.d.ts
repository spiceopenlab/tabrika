// What the home page runs of extension/src/device-view.ts and qr.ts, which the extension's own compile puts beside it as
// device-view.js and qr.js: the page states the parts it reads itself. test/home-devices.test.ts holds the files to them.
import type { Model } from './home-logic.d.ts';

/** What the person asked of a device, which the page passes on. */
export type DeviceAsk = { readonly kind: string };

/** A button; what its press does is the logic's, but for a message to pass on and a link to copy. */
export interface DeviceButton {
  key: string;
  text: string;
  about: string;
  look: 'primary' | 'secondary' | 'ghost' | 'danger';
  off: boolean;
  busy: boolean;
}

/** The page's own state of the devices, which it passes on. */
export type DevicePage = { readonly since: Readonly<Record<string, number>> };

export interface DeviceRow {
  key: string;
  name: string;
  shared: boolean;
  line: string;
  answers: DeviceButton[];
  remove?: DeviceButton;
}

/** Something to switch or tick, with its press. */
export interface DeviceSwitch {
  key: string;
  label: string;
  text: string;
  on: boolean;
  press: DeviceButton;
}

/** An agent the device allowed. */
export interface DeviceAgent {
  key: string;
  name: string;
  until: string;
}

/** The devices of every hub that is on here, and for each hub with one whether it may allow new agents. */
export interface DeviceList {
  text: string;
  rows: DeviceRow[];
  switches: DeviceSwitch[];
  add?: DeviceButton;
}

export interface DeviceDialog {
  title: string;
  about: string;
  text?: string;
  agents?: { text: string; rows: DeviceAgent[] };
  stop?: DeviceSwitch;
  choices?: DeviceButton[];
  alert?: { tone: 'info' | 'success' | 'danger'; head: string; text: string };
  scan?: { link: string; copy: DeviceButton; copied: string; aside: boolean };
  device?: { name: string; email: string };
  field?: { label: string; hint: string; wrong: string };
  status: string;
  close: DeviceButton;
  press?: DeviceButton;
}

/** The parts of device-view.ts the page runs. */
export interface DeviceLogic {
  DEVICE_START: DevicePage;
  deviceView(
    model: Model,
    page: DevicePage,
    shown: boolean,
    now: number,
    when: (iso: string, now: Date) => string,
  ): {
    page: DevicePage;
    list?: DeviceList;
    dialog?: DeviceDialog;
    wakeAt?: number;
  };
  devicePress(
    page: DevicePage,
    model: Model,
    button: DeviceButton,
    typed: string,
    now: number,
  ): { page: DevicePage; act?: { send?: DeviceAsk; copy?: string } };
  devicePressed(
    page: DevicePage,
    model: Model,
    button: DeviceButton,
    result: unknown,
  ): { page: DevicePage; told: string };
  deviceCopied(page: DevicePage, model: Model, ok: boolean): DevicePage;
}

/** The parts of qr.ts the page runs: a QR code's rows, with its quiet zone, or undefined for a link too long for one; and
 * their dark squares as one path. */
export interface QrLogic {
  qrCode(text: string): readonly (readonly boolean[])[] | undefined;
  qrPath(rows: readonly (readonly boolean[])[]): string;
}
