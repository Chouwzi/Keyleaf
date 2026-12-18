import { describe, expect, it } from 'vitest';
import hostLinkV2Vectors from '../../../contracts/golden-vectors/host-link-v2.json';
import {
  HOST_LINK_DOMAINS,
  HOST_LINK_FRAMES,
  createIntentRequest,
  isHostLinkFrame,
  isIntentReply,
  isIntentRequest,
  isStatePatch,
  isTelemetryFrame,
  parseHostLinkFrame,
  parseHostToWebFrame,
} from './hostLink';

describe('4-frame HostLink v2 contract & golden vectors', () => {
  it('parses and round-trips every validFrames entry in contracts/golden-vectors/host-link-v2.json', () => {
    expect(hostLinkV2Vectors.validFrames.length).toBeGreaterThanOrEqual(12);
    const seenFrameTypes = new Set<string>();
    const seenDomains = new Set<string>();

    for (const entry of hostLinkV2Vectors.validFrames) {
      const serialized = JSON.stringify(entry.frame);
      const parsed = parseHostLinkFrame(serialized);
      expect(parsed, `Expected valid golden frame "${entry.id}" to parse`).not.toBeNull();
      expect(isHostLinkFrame(entry.frame), `Expected "${entry.id}" to satisfy isHostLinkFrame`).toBe(true);
      expect(parsed?.frame).toBe(entry.frameType);
      expect(JSON.parse(JSON.stringify(parsed))).toEqual(entry.frame);

      seenFrameTypes.add(entry.frameType);
      seenDomains.add(entry.domain);

      if (entry.frameType === 'intent_req') {
        expect(isIntentRequest(parsed)).toBe(true);
        expect(parseHostToWebFrame(serialized)).toBeNull();
      } else {
        expect(parseHostToWebFrame(serialized)).toEqual(parsed);
        if (entry.frameType === 'intent_res') expect(isIntentReply(parsed)).toBe(true);
        if (entry.frameType === 'state_patch') expect(isStatePatch(parsed)).toBe(true);
        if (entry.frameType === 'telemetry') expect(isTelemetryFrame(parsed)).toBe(true);
      }
    }

    expect(seenFrameTypes).toEqual(new Set(HOST_LINK_FRAMES));
    expect(seenDomains).toEqual(new Set(HOST_LINK_DOMAINS));
  });

  it('rejects every invalidFrames entry in contracts/golden-vectors/host-link-v2.json', () => {
    expect(hostLinkV2Vectors.invalidFrames.length).toBeGreaterThanOrEqual(8);
    for (const entry of hostLinkV2Vectors.invalidFrames) {
      const serialized = JSON.stringify(entry.frame);
      expect(
        parseHostLinkFrame(serialized),
        `Invalid golden frame "${entry.id}" (${entry.reason}) must be rejected`,
      ).toBeNull();
      expect(
        isHostLinkFrame(entry.frame),
        `Invalid golden frame "${entry.id}" must fail isHostLinkFrame`,
      ).toBe(false);
    }
  });

  it('builds valid typed IntentRequests via createIntentRequest and rejects malformed JSON/primitives', () => {
    const req = createIntentRequest(
      'vault.updatePreferences',
      { micSensitivity: 60, noiseSuppression: true },
      'op_pref_1',
    );
    expect(req).toEqual({
      frame: 'intent_req',
      intentId: 'op_pref_1',
      domain: 'vault',
      op: 'vault.updatePreferences',
      payload: { micSensitivity: 60, noiseSuppression: true },
    });
    expect(parseHostLinkFrame(JSON.stringify(req))).toEqual(req);

    expect(parseHostLinkFrame('{bad-json')).toBeNull();
    expect(parseHostLinkFrame(null)).toBeNull();
    expect(parseHostLinkFrame(42)).toBeNull();
    expect(parseHostLinkFrame([])).toBeNull();

    // Custom summary prompt > 600 chars rejected
    expect(
      parseHostLinkFrame(
        createIntentRequest(
          'vault.updatePreferences',
          { customSummaryPrompt: 'a'.repeat(601) },
          'op_bad_prompt',
        ),
      ),
    ).toBeNull();

    // Empty secret string rejected in WriteOnlySecrets (must be omitted, null, or minLength 1)
    expect(
      parseHostLinkFrame({
        frame: 'intent_req',
        intentId: 'op_bad_secret',
        domain: 'vault',
        op: 'vault.updateEndpoint',
        payload: {
          config: { baseUrl: 'https://notes.example.com/v1' },
          writeOnlySecrets: { apiKey: '' },
        },
      }),
    ).toBeNull();

    // The patch guard must validate the thinking fields it already allows through
    // ENDPOINT_CONFIG_KEYS, so an unknown mode or an over-long instruction is rejected.
    for (const thinkingEffortMode of ['turbo', '', 3, null]) {
      expect(
        parseHostLinkFrame({
          frame: 'intent_req',
          intentId: 'op_bad_mode',
          domain: 'vault',
          op: 'vault.updateEndpoint',
          payload: {
            config: { baseUrl: 'https://notes.example.com/v1', thinkingEffortMode },
          },
        }),
      ).toBeNull();
    }
    expect(
      parseHostLinkFrame({
        frame: 'intent_req',
        intentId: 'op_long_effort',
        domain: 'vault',
        op: 'vault.updateEndpoint',
        payload: {
          config: { baseUrl: 'https://notes.example.com/v1', customThinkingEffort: 'x'.repeat(49) },
        },
      }),
    ).toBeNull();
    // The valid shapes still pass, including the 48-character boundary.
    for (const config of [
      { baseUrl: 'https://notes.example.com/v1', thinkingEffortMode: 'high' },
      { baseUrl: 'https://notes.example.com/v1', thinkingEffortMode: 'custom', customThinkingEffort: 'x'.repeat(48) },
      { baseUrl: 'https://notes.example.com/v1', customThinkingEffort: '' },
    ]) {
      expect(
        parseHostLinkFrame({
          frame: 'intent_req',
          intentId: 'op_ok_thinking',
          domain: 'vault',
          op: 'vault.updateEndpoint',
          payload: { config },
        }),
      ).not.toBeNull();
    }

    // IntentReply ok:true with extra unknown field rejected
    expect(
      parseHostLinkFrame({
        frame: 'intent_res',
        intentId: 'op_1',
        ok: true,
        error: { code: 'INTERNAL_ERROR', userMessage: 'Should not exist when ok=true' },
      }),
    ).toBeNull();

    // Non-positive playback speed rejected
    expect(
      parseHostLinkFrame({
        frame: 'intent_req',
        intentId: 'op_speed',
        domain: 'playback',
        op: 'playback.setSpeed',
        payload: { lectureId: 'l_1', speed: 0 },
      }),
    ).toBeNull();
  });
});
