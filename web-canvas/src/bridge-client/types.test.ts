import { describe, expect, it } from 'vitest';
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
} from './types';

describe('bridge-client types contract', () => {
  it('exposes the exact 8 Kotlin-to-Web and 23 Web-to-Kotlin message types', () => {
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
});
