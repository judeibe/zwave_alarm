import { describe, expect, it, vi } from 'vitest';
import { CommandClasses } from '@zwave-js/core';
import { KeypadNotFoundError, KeypadService, KeypadUnsupportedError } from '../../src/keypads/keypad-service.js';
import { ringKeypadV2Adapter } from '../../src/keypads/adapters/ring-keypad-v2.adapter.js';
import { acmePadAdapter } from './fixtures/keypad-adapters/acme-pad.adapter.js';

function build() {
  const writer = vi.fn().mockResolvedValue(undefined);
  const service = new KeypadService(writer);
  return { service, writer };
}

const entryControl = (eventType: number, eventData?: string) => ({
  commandClass: CommandClasses['Entry Control'],
  args: { eventType, eventData },
});

describe('KeypadService', () => {
  it('lists added keypads as summaries and announces new ones once', () => {
    const { service } = build();
    const changed = vi.fn();
    service.on('keypad_changed', changed);

    service.add(12, ringKeypadV2Adapter, { batteryLevel: 87 });
    service.add(12, ringKeypadV2Adapter);

    expect(changed).toHaveBeenCalledTimes(1);
    expect(service.list()).toEqual([
      {
        nodeId: 12,
        adapterId: 'ring-keypad-v2',
        label: 'Ring Keypad v2',
        capabilities: ['arm_disarm', 'emergency', 'indicators', 'chime'],
        chimeSounds: ['double_beep', 'guitar', 'wind_chimes', 'bing_bong', 'doorbell'],
        connectivityStatus: 'online',
        batteryLevel: 87,
      },
    ]);
  });

  it('announces connectivity and battery changes, and nothing when nothing changed', () => {
    const { service } = build();
    service.add(12, ringKeypadV2Adapter);
    const changed = vi.fn();
    service.on('keypad_changed', changed);

    service.updateStatus(12, { connectivityStatus: 'offline' });
    service.updateStatus(12, { connectivityStatus: 'offline' });
    service.updateStatus(12, { batteryLevel: 55 });

    expect(changed).toHaveBeenCalledTimes(2);
    expect(service.list()[0]).toMatchObject({ connectivityStatus: 'offline', batteryLevel: 55 });
  });

  it('announces a keypad as online only when it appears online or returns from offline', () => {
    const { service } = build();
    const online = vi.fn();
    const changed = vi.fn();
    service.on('keypad_online', online);
    service.on('keypad_changed', changed);

    service.add(12, ringKeypadV2Adapter);
    service.add(12, ringKeypadV2Adapter);
    expect(online).toHaveBeenCalledTimes(1);
    expect(online).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId: 12, connectivityStatus: 'online' }));

    service.updateStatus(12, { batteryLevel: 80 });
    service.updateStatus(12, { connectivityStatus: 'online' });
    expect(online).toHaveBeenCalledTimes(1);

    service.updateStatus(12, { connectivityStatus: 'offline' });
    expect(online).toHaveBeenCalledTimes(1);
    service.updateStatus(12, { connectivityStatus: 'online' });
    expect(online).toHaveBeenCalledTimes(2);
    // The clients' stream still hears about every change, battery included.
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('does not announce a keypad added offline as online until it returns', () => {
    const { service } = build();
    const online = vi.fn();
    service.on('keypad_online', online);

    service.add(12, ringKeypadV2Adapter, { connectivityStatus: 'offline' });
    expect(online).not.toHaveBeenCalled();

    service.updateStatus(12, { connectivityStatus: 'online' });
    expect(online).toHaveBeenCalledTimes(1);
  });

  it('publishes decoded input to clients without the entered code, and with it to the controller', () => {
    const { service } = build();
    service.add(12, ringKeypadV2Adapter);
    const publicEvent = vi.fn();
    const internalEvent = vi.fn();
    service.on('keypad_event', publicEvent);
    service.on('keypad_input', internalEvent);

    service.receive(12, entryControl(2, '1234'));

    expect(publicEvent).toHaveBeenCalledWith({ nodeId: 12, adapterId: 'ring-keypad-v2', input: { kind: 'code_entered' } });
    expect(JSON.stringify(publicEvent.mock.calls)).not.toContain('1234');
    expect(internalEvent).toHaveBeenCalledWith({
      nodeId: 12,
      adapterId: 'ring-keypad-v2',
      input: { kind: 'code_entered', code: '1234' },
    });
  });

  it('ignores notifications that are not input, and ones from unknown nodes', () => {
    const { service } = build();
    service.add(12, ringKeypadV2Adapter);
    const publicEvent = vi.fn();
    service.on('keypad_event', publicEvent);

    service.receive(12, entryControl(0));
    service.receive(99, entryControl(5));

    expect(publicEvent).not.toHaveBeenCalled();
  });

  describe('reportCodeRejected', () => {
    it('publishes the reporting keypad and count without feeding the event back to the controller', () => {
      const { service } = build();
      service.add(12, ringKeypadV2Adapter);
      service.add(13, acmePadAdapter);
      const publicEvent = vi.fn();
      const internalEvent = vi.fn();
      service.on('keypad_event', publicEvent);
      service.on('keypad_input', internalEvent);

      service.reportCodeRejected(13, 2);

      expect(publicEvent).toHaveBeenCalledExactlyOnceWith({
        nodeId: 13,
        adapterId: acmePadAdapter.id,
        input: { kind: 'code_rejected', attempts: 2 },
      });
      expect(internalEvent).not.toHaveBeenCalled();
    });

    it('does not publish a rejection from an unregistered keypad', () => {
      const { service } = build();
      service.add(12, ringKeypadV2Adapter);
      const publicEvent = vi.fn();
      service.on('keypad_event', publicEvent);

      service.reportCodeRejected(99, 1);

      expect(publicEvent).not.toHaveBeenCalled();
    });
  });

  it('indicates on every keypad that supports indicators, using each one\'s own adapter', async () => {
    const { service, writer } = build();
    service.add(12, ringKeypadV2Adapter);
    service.add(13, acmePadAdapter);

    await service.indicateAll({ kind: 'mode', mode: 'armed_away' });

    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith(12, [
      { commandClass: CommandClasses.Indicator, endpoint: 0, property: 11, propertyKey: 1, value: 99 },
    ]);
  });

  it('skips an indication the adapter cannot render, and never throws when the write fails', async () => {
    const { service, writer } = build();
    service.add(13, acmePadAdapter);
    await service.indicate(13, { kind: 'alarm' });
    expect(writer).not.toHaveBeenCalled();

    service.add(12, ringKeypadV2Adapter);
    writer.mockRejectedValueOnce(new Error('node asleep'));
    await expect(service.indicate(12, { kind: 'alarm' })).resolves.toBe(false);
  });

  it('reports whether an indication reached the keypad', async () => {
    const { service, writer } = build();
    service.add(12, ringKeypadV2Adapter);
    service.add(13, acmePadAdapter);

    // Delivered, and nothing to write for a keypad that cannot render it, both count as shown.
    await expect(service.indicate(12, { kind: 'alarm' })).resolves.toBe(true);
    await expect(service.indicate(13, { kind: 'alarm' })).resolves.toBe(true);
    // Not delivered: the write failed, or there is no such keypad.
    writer.mockRejectedValueOnce(new Error('node asleep'));
    await expect(service.indicate(12, { kind: 'alarm' })).resolves.toBe(false);
    await expect(service.indicate(99, { kind: 'alarm' })).resolves.toBe(false);
  });

  it('reports indicateAll as delivered only when every keypad write succeeded', async () => {
    const { service, writer } = build();
    service.add(12, ringKeypadV2Adapter);
    service.add(14, ringKeypadV2Adapter);

    await expect(service.indicateAll({ kind: 'mode', mode: 'armed_home' })).resolves.toBe(true);
    writer.mockRejectedValueOnce(new Error('node asleep'));
    await expect(service.indicateAll({ kind: 'mode', mode: 'armed_home' })).resolves.toBe(false);
  });

  describe('chime', () => {
    it('writes the chime through the adapter', async () => {
      const { service, writer } = build();
      service.add(12, ringKeypadV2Adapter);

      await service.chime(12, 'doorbell', 70);

      expect(writer).toHaveBeenCalledWith(12, [
        { commandClass: CommandClasses.Indicator, endpoint: 0, property: 100, propertyKey: 9, value: 70 },
      ]);
    });

    it('rejects an unknown keypad, an unknown sound and a keypad without chime', async () => {
      const { service } = build();
      service.add(12, ringKeypadV2Adapter);
      service.add(13, acmePadAdapter);

      await expect(service.chime(99, 'doorbell')).rejects.toBeInstanceOf(KeypadNotFoundError);
      await expect(service.chime(12, 'kazoo')).rejects.toBeInstanceOf(KeypadUnsupportedError);
      await expect(service.chime(13, 'doorbell')).rejects.toBeInstanceOf(KeypadUnsupportedError);
    });
  });
});
