import { describe, expect, it } from 'vitest';
import bridgeRoundtripVectors from '../../../contracts/golden-vectors/bridge-roundtrip.json';
import hostLinkV2Vectors from '../../../contracts/golden-vectors/host-link-v2.json';
import contractsManifest from '../../../contracts/manifest.json';
import {
  KOTLIN_MESSAGE_TYPES,
  WEB_MESSAGE_TYPES,
  createWebEnvelope,
  isBridgeEnvelope,
  isKotlinMessageType,
  isWebMessageType,
  parseKotlinMessage,
  type ApplyPatchOpsPayload,
  type BlockDelta,
  type HydrateStatePayload,
  type WebMessageType,
  type WebPayloadMap,
} from './types';

describe('bridge-client types contract', () => {
  it('exposes the exact 8 Kotlin-to-Web and 24 Web-to-Kotlin message types', () => {
    expect(KOTLIN_MESSAGE_TYPES).toEqual([
      'HydrateState',
      'ApplyPatchOps',
      'LiveTranscript',
      'AudioStatus',
      'PlaybackProgress',
      'SearchResults',
      'TestConnectionResult',
      'ExportResult',
    ]);
    expect(WEB_MESSAGE_TYPES).toEqual([
      'Ready',
      'SelectCourse',
      'SaveCourse',
      'DeleteCourse',
      'SelectLecture',
      'DeleteLecture',
      'RenameLecture',
      'StartLecture',
      'PauseLecture',
      'ResumeLecture',
      'StopLecture',
      'UserEditBlock',
      'UserCreateBlock',
      'UserDeleteBlock',
      'SeekAudio',
      'TogglePlayPause',
      'SetPlaybackSpeed',
      'SearchQuery',
      'SaveSettings',
      'TestConnection',
      'SetTheme',
      'ExportMarkdown',
      'SaveAnchor',
      'RequestPermissions',
    ]);
    expect(isKotlinMessageType('HydrateState')).toBe(true);
    expect(isKotlinMessageType('Ready')).toBe(false);
    expect(isWebMessageType('StartLecture')).toBe(true);
    expect(isWebMessageType('ApplyPatchOps')).toBe(false);
  });

  it('builds valid Web-to-Kotlin envelopes with and without requestId', () => {
    const ready = createWebEnvelope('Ready', { anchorBlockId: null });
    expect(ready).toEqual({
      type: 'Ready',
      payload: { anchorBlockId: null },
    });
    expect('requestId' in ready).toBe(false);
    expect(isBridgeEnvelope(ready)).toBe(true);

    const search = createWebEnvelope('SearchQuery', { query: 'AVL' }, 'req_42');
    expect(search).toEqual({
      type: 'SearchQuery',
      requestId: 'req_42',
      payload: { query: 'AVL' },
    });
    expect(isBridgeEnvelope(search)).toBe(true);
  });

  it('parses HydrateState and ApplyPatchOps covering all 4 BlockDelta variants', () => {
    const hydratePayload: HydrateStatePayload = {
      courses: [
        {
          id: 'c_1',
          title: 'Data Structures',
          colorHex: '#2563EB',
          glossaryHint: 'AVL, Big-O',
          createdAt: 100,
          updatedAt: 200,
        },
      ],
      activeCourseId: 'c_1',
      lectures: [],
      activeLectureId: null,
      blocks: [],
      revision: 1,
      theme: 'light',
      settings: {
        baseUrl: 'http://127.0.0.1:8045/v1',
        apiKey: 'sk-test',
        liveModel: 'gemini-4-hydrogen-low',
        consolidatorModel: 'gemini-4-hydrogen-medium',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
        thinkingEffortMode: 'model-default',
        customThinkingEffort: '',
        theme: 'light',
      },
      audioStatus: {
        lectureId: null,
        captureState: 'IDLE',
        elapsedMs: 0,
        rmsDb: -60,
        pendingChunks: 0,
        isSilenced: false,
      },
      permissions: {
        microphoneGranted: true,
        notificationsGranted: true,
        batteryUnrestricted: false,
      },
    };

    const parsedHydrate = parseKotlinMessage(
      JSON.stringify({
        type: 'HydrateState',
        requestId: 'r_1',
        payload: hydratePayload,
      }),
    );
    expect(parsedHydrate?.type).toBe('HydrateState');
    if (parsedHydrate?.type === 'HydrateState') {
      expect(parsedHydrate.payload.courses[0]?.title).toBe('Data Structures');
      expect(parsedHydrate.payload.theme).toBe('light');
    }

    const sampleBlock = {
      id: 'b_1',
      lectureId: 'l_1',
      sortKey: 'a0',
      type: 'math' as const,
      contentMd: 'O(n \\log n)',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 1000,
      audioEndMs: 5000,
      status: 'stable' as const,
      supersededBy: null,
      revision: 2,
      updatedAt: 5500,
    };

    const deltas: BlockDelta[] = [
      { type: 'insert', block: sampleBlock, afterBlockId: null },
      { type: 'update', block: sampleBlock },
      { type: 'retract', blockId: 'b_0', reason: 'Corrected', supersededBy: 'b_1' },
      {
        type: 'replace',
        retractedBlockId: 'b_old',
        reason: 'Consolidated',
        replacement: sampleBlock,
      },
    ];

    const patchPayload: ApplyPatchOpsPayload = {
      lectureId: 'l_1',
      revision: 4,
      mutations: deltas,
    };

    const parsedPatch = parseKotlinMessage({
      type: 'ApplyPatchOps',
      payload: patchPayload,
    });
    expect(parsedPatch?.type).toBe('ApplyPatchOps');
    if (parsedPatch?.type === 'ApplyPatchOps') {
      expect(parsedPatch.payload.mutations).toHaveLength(4);
    }
  });

  it('parses AudioStatus, PlaybackProgress, TestConnectionResult, and ExportResult', () => {
    expect(
      parseKotlinMessage({
        type: 'AudioStatus',
        payload: {
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: 12000,
          rmsDb: -18.2,
          pendingChunks: 2,
          isSilenced: false,
        },
      })?.type,
    ).toBe('AudioStatus');

    expect(
      parseKotlinMessage({
        type: 'PlaybackProgress',
        payload: {
          lectureId: 'l_1',
          positionMs: 4200,
          durationMs: 60000,
          isPlaying: true,
          speed: 1.25,
        },
      })?.type,
    ).toBe('PlaybackProgress');

    expect(
      parseKotlinMessage({
        type: 'TestConnectionResult',
        payload: {
          ok: true,
          latencyMs: 2100,
          model: 'gemini-4-hydrogen-low',
          error: null,
        },
      })?.type,
    ).toBe('TestConnectionResult');

    expect(
      parseKotlinMessage({
        type: 'ExportResult',
        payload: {
          ok: true,
          mode: 'clipboard',
          message: 'Copied',
        },
      })?.type,
    ).toBe('ExportResult');
  });

  it('rejects malformed JSON, invalid envelopes, and non-Kotlin message types', () => {
    expect(parseKotlinMessage('{not-valid-json')).toBeNull();
    expect(parseKotlinMessage(null)).toBeNull();
    expect(parseKotlinMessage({ type: 'HydrateState' })).toBeNull();
    expect(parseKotlinMessage({ type: 'HydrateState', payload: [] })).toBeNull();
    expect(parseKotlinMessage({ type: 'HydrateState', payload: null })).toBeNull();
    expect(
      parseKotlinMessage({
        type: 'HydrateState',
        requestId: 123,
        payload: {},
      }),
    ).toBeNull();
    expect(
      parseKotlinMessage({
        type: 'StartLecture',
        payload: { courseId: 'c_1' },
      }),
    ).toBeNull();
    expect(
      parseKotlinMessage({
        type: 'UnknownEvent',
        payload: {},
      }),
    ).toBeNull();
  });

  it('accepts Kotlin push envelopes with explicit requestId: null when payload is valid', () => {
    const pushEnvelopes = [
      {
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [],
          activeCourseId: null,
          lectures: [],
          activeLectureId: null,
          blocks: [],
          revision: 0,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: null,
            captureState: 'IDLE',
            elapsedMs: 0,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: false,
          },
        },
      },
      {
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'l_1',
          revision: 2,
          mutations: [
            {
              type: 'retract',
              blockId: 'b_1',
              reason: null,
              supersededBy: null,
            },
          ],
        },
      },
      {
        type: 'LiveTranscript',
        requestId: null,
        payload: {
          lectureId: 'l_1',
          text: 'Binary search divides the sorted array in half.',
          timestampMs: 4200,
        },
      },
      {
        type: 'AudioStatus',
        requestId: null,
        payload: {
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: 4200,
          rmsDb: -18.5,
          pendingChunks: 1,
          isSilenced: false,
        },
      },
      {
        type: 'PlaybackProgress',
        requestId: null,
        payload: {
          lectureId: 'l_1',
          positionMs: 1000,
          durationMs: 4200,
          isPlaying: false,
          speed: 1.0,
        },
      },
      {
        type: 'SearchResults',
        requestId: null,
        payload: {
          query: 'binary search',
          hits: [
            {
              blockId: 'b_2',
              lectureId: 'l_1',
              courseId: 'c_1',
              lectureTitle: 'Lecture 1',
              courseTitle: 'Algorithms',
              blockType: 'paragraph',
              snippet: 'Binary search',
              audioStartMs: 1000,
              rank: -1.5,
            },
          ],
        },
      },
    ];

    for (const envelope of pushEnvelopes) {
      const serialized = JSON.stringify(envelope);
      const parsed = parseKotlinMessage(serialized);
      expect(parsed, `Expected ${envelope.type} with requestId:null to parse`).not.toBeNull();
      expect(parsed?.type).toBe(envelope.type);
      expect(parsed?.requestId).toBeNull();
    }
  });

  it('rejects non-plain objects, inherited envelope properties, and blank/whitespace types', () => {
    expect(
      parseKotlinMessage({
        type: 'LiveTranscript',
        payload: new Date(),
      }),
    ).toBeNull();
    expect(
      parseKotlinMessage({
        type: 'LiveTranscript',
        payload: new Map(),
      }),
    ).toBeNull();
    expect(
      parseKotlinMessage({
        type: 'LiveTranscript',
        payload: /regex/,
      }),
    ).toBeNull();

    const inheritedEnvelope = Object.create({
      type: 'LiveTranscript',
      payload: {
        lectureId: 'l_1',
        text: 'hello',
        timestampMs: 100,
      },
    });
    expect(isBridgeEnvelope(inheritedEnvelope)).toBe(false);
    expect(parseKotlinMessage(inheritedEnvelope)).toBeNull();

    expect(isBridgeEnvelope({ type: '   ', payload: {} })).toBe(false);
    expect(parseKotlinMessage({ type: '\t\n', payload: {} })).toBeNull();
  });

  it('rejects malformed per-message payloads and invalid BlockDelta variants', () => {
    expect(
      parseKotlinMessage({
        type: 'HydrateState',
        payload: {},
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'ApplyPatchOps',
        payload: {
          lectureId: 'l_1',
          revision: 1,
          mutations: [{ type: 'bogus_op' }],
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'ApplyPatchOps',
        payload: {
          lectureId: 'l_1',
          revision: 1,
          mutations: [
            {
              type: 'insert',
              block: { id: 'b_1' },
            },
          ],
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'LiveTranscript',
        payload: {
          lectureId: '',
          text: 'hello',
          timestampMs: 0,
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'AudioStatus',
        payload: {
          lectureId: 'l_1',
          captureState: 'BOGUS',
          elapsedMs: 0,
          rmsDb: -20,
          pendingChunks: 0,
          isSilenced: false,
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'PlaybackProgress',
        payload: {
          lectureId: null,
          positionMs: 0,
          durationMs: 0,
          isPlaying: false,
          speed: Number.POSITIVE_INFINITY,
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'SearchResults',
        payload: {
          query: 'test',
          hits: [{ blockId: 'b_1' }],
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'TestConnectionResult',
        payload: {
          ok: 'yes',
          latencyMs: 100,
          model: 'm',
        },
      }),
    ).toBeNull();

    expect(
      parseKotlinMessage({
        type: 'ExportResult',
        payload: {
          ok: true,
          mode: 'pdf',
          message: 'bad mode',
        },
      }),
    ).toBeNull();
  });

  it('round-trips all canonical golden bridge vectors identically to Kotlin :core-model', () => {
    expect([...KOTLIN_MESSAGE_TYPES]).toEqual(bridgeRoundtripVectors.registries.kotlinMessageTypes);
    expect([...WEB_MESSAGE_TYPES]).toEqual(bridgeRoundtripVectors.registries.webMessageTypes);
    expect(['model-default', 'low', 'medium', 'high', 'custom']).toEqual(
      bridgeRoundtripVectors.registries.thinkingEffortModes,
    );

    expect(bridgeRoundtripVectors.kotlinToWeb.length).toBeGreaterThanOrEqual(8);
    const coveredKotlinTypes = new Set<string>();
    for (const vector of bridgeRoundtripVectors.kotlinToWeb) {
      const serialized = JSON.stringify(vector.envelope);
      const parsed = parseKotlinMessage(serialized);
      expect(parsed, `Golden vector "${vector.id}" failed parseKotlinMessage`).not.toBeNull();
      expect(parsed?.type).toBe(vector.envelope.type);
      expect(JSON.parse(JSON.stringify(parsed))).toEqual(vector.envelope);
      coveredKotlinTypes.add(vector.envelope.type);
    }
    expect(coveredKotlinTypes).toEqual(new Set(KOTLIN_MESSAGE_TYPES));

    expect(bridgeRoundtripVectors.webToKotlin.length).toBeGreaterThanOrEqual(8);
    for (const vector of bridgeRoundtripVectors.webToKotlin) {
      const env = vector.envelope;
      expect(isBridgeEnvelope(env), `Web golden vector "${vector.id}" invalid envelope`).toBe(true);
      expect(isWebMessageType(env.type), `Web golden vector "${vector.id}" unknown type`).toBe(true);
      expect(
        parseKotlinMessage(env),
        `Web golden vector "${vector.id}" must not parse as Kotlin->Web`,
      ).toBeNull();

      const rebuilt = createWebEnvelope(
        env.type as WebMessageType,
        env.payload as WebPayloadMap[WebMessageType],
        env.requestId ?? undefined,
      );
      expect(rebuilt.type).toBe(env.type);
      expect(rebuilt.payload).toEqual(env.payload);
    }

    expect(bridgeRoundtripVectors.invalidKotlinToWeb.length).toBeGreaterThanOrEqual(5);
    for (const invalid of bridgeRoundtripVectors.invalidKotlinToWeb) {
      expect(
        parseKotlinMessage(JSON.stringify(invalid.envelope)),
        `Invalid golden vector "${invalid.id}" (${invalid.reason}) must be rejected`,
      ).toBeNull();
    }
  });

  it('validates optional AppSettings vault redaction and clear-intent fields strictly', () => {
    const validRedacted = parseKotlinMessage({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: null,
        blocks: [],
        revision: 0,
        theme: 'dark',
        settings: {
          baseUrl: 'https://notes.example.com/v1',
          apiKey: '',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: 'svc-id',
          cfAccessClientSecret: '',
          theme: 'dark',
          hasApiKey: true,
          hasCfAccess: false,
          vaultStatus: 'ok',
        },
        audioStatus: {
          lectureId: null,
          captureState: 'IDLE',
          elapsedMs: 0,
          rmsDb: -60,
          pendingChunks: 0,
          isSilenced: false,
        },
        permissions: {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        },
      },
    });
    expect(validRedacted?.type).toBe('HydrateState');
    if (validRedacted?.type === 'HydrateState') {
      expect(validRedacted.payload.settings.hasApiKey).toBe(true);
      expect(validRedacted.payload.settings.vaultStatus).toBe('ok');
    }

    expect(
      parseKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [],
          activeCourseId: null,
          lectures: [],
          activeLectureId: null,
          blocks: [],
          revision: 0,
          theme: 'light',
          settings: {
            baseUrl: '',
            apiKey: '',
            liveModel: 'm',
            consolidatorModel: 'm',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
            hasApiKey: 'yes',
            vaultStatus: 'ok',
          },
          audioStatus: {
            lectureId: null,
            captureState: 'IDLE',
            elapsedMs: 0,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: false,
            notificationsGranted: false,
            batteryUnrestricted: false,
          },
        },
      }),
    ).toBeNull();
  });

  it('ships complete 4-frame HostLink v2 golden vectors across all 4 domains', () => {
    expect(contractsManifest.protocolVersion).toBe(2);
    expect(contractsManifest.frames).toEqual(['intent_req', 'intent_res', 'state_patch', 'telemetry']);
    expect(contractsManifest.domains).toEqual(['notebook', 'capture', 'playback', 'vault']);

    const seenFrames = new Set(hostLinkV2Vectors.validFrames.map((v) => v.frameType));
    const seenDomains = new Set(hostLinkV2Vectors.validFrames.map((v) => v.domain));
    expect(seenFrames).toEqual(new Set(contractsManifest.frames));
    expect(seenDomains).toEqual(new Set(contractsManifest.domains));
    expect(hostLinkV2Vectors.invalidFrames.length).toBeGreaterThanOrEqual(6);
  });
});
