#include <jni.h>
#include <opus.h>
#include <cstdint>
#include <new>

namespace {

struct OpusEncoderHandle {
    OpusEncoder* encoder = nullptr;
    int sampleRate = 16000;
    int channels = 1;
    int preSkip48k = 312;
};

void throwIllegalState(JNIEnv* env, const char* msg) {
    if (env->ExceptionCheck()) {
        return;
    }
    jclass cls = env->FindClass("java/lang/IllegalStateException");
    if (cls != nullptr) {
        env->ThrowNew(cls, msg);
        env->DeleteLocalRef(cls);
    }
}

void throwIllegalArg(JNIEnv* env, const char* msg) {
    if (env->ExceptionCheck()) {
        return;
    }
    jclass cls = env->FindClass("java/lang/IllegalArgumentException");
    if (cls != nullptr) {
        env->ThrowNew(cls, msg);
        env->DeleteLocalRef(cls);
    }
}

} // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_voicenote_audiocapture_opus_OpusNativeBridge_nativeCreate(
        JNIEnv* env,
        jobject /* thiz */,
        jint sampleRate,
        jint channels,
        jint bitrateBps,
        jint complexity) {
    if (sampleRate <= 0 || (48000 % sampleRate) != 0) {
        throwIllegalArg(env, "Unsupported Opus sample rate");
        return 0;
    }
    if (channels != 1 && channels != 2) {
        throwIllegalArg(env, "Unsupported channel count");
        return 0;
    }

    int err = OPUS_OK;
    OpusEncoder* enc = opus_encoder_create(sampleRate, channels, OPUS_APPLICATION_VOIP, &err);
    if (enc == nullptr || err != OPUS_OK) {
        if (enc != nullptr) {
            opus_encoder_destroy(enc);
        }
        throwIllegalState(env, opus_strerror(err));
        return 0;
    }

    auto failCleanup = [&](const char* reason) -> jlong {
        opus_encoder_destroy(enc);
        throwIllegalState(env, reason);
        return 0;
    };

    if (opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrateBps)) != OPUS_OK) {
        return failCleanup("OPUS_SET_BITRATE failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_VBR(1)) != OPUS_OK) {
        return failCleanup("OPUS_SET_VBR failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(0)) != OPUS_OK) {
        return failCleanup("OPUS_SET_VBR_CONSTRAINT failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE)) != OPUS_OK) {
        return failCleanup("OPUS_SET_SIGNAL failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_MAX_BANDWIDTH(OPUS_BANDWIDTH_WIDEBAND)) != OPUS_OK) {
        return failCleanup("OPUS_SET_MAX_BANDWIDTH failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(complexity)) != OPUS_OK) {
        return failCleanup("OPUS_SET_COMPLEXITY failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_DTX(0)) != OPUS_OK) {
        return failCleanup("OPUS_SET_DTX failed");
    }
    if (opus_encoder_ctl(enc, OPUS_SET_INBAND_FEC(0)) != OPUS_OK) {
        return failCleanup("OPUS_SET_INBAND_FEC failed");
    }

    opus_int32 lookahead = 0;
    if (opus_encoder_ctl(enc, OPUS_GET_LOOKAHEAD(&lookahead)) != OPUS_OK) {
        return failCleanup("OPUS_GET_LOOKAHEAD failed");
    }

    auto* holder = new (std::nothrow) OpusEncoderHandle();
    if (holder == nullptr) {
        return failCleanup("Out of memory allocating OpusEncoderHandle");
    }
    holder->encoder = enc;
    holder->sampleRate = sampleRate;
    holder->channels = channels;
    holder->preSkip48k = static_cast<int>(lookahead) * (48000 / sampleRate);
    return reinterpret_cast<jlong>(holder);
}

JNIEXPORT jint JNICALL
Java_com_voicenote_audiocapture_opus_OpusNativeBridge_nativeGetPreSkip48k(
        JNIEnv* env,
        jobject /* thiz */,
        jlong handle) {
    auto* holder = reinterpret_cast<OpusEncoderHandle*>(handle);
    if (holder == nullptr || holder->encoder == nullptr) {
        throwIllegalState(env, "Opus encoder handle is closed");
        return 0;
    }
    return static_cast<jint>(holder->preSkip48k);
}

JNIEXPORT jint JNICALL
Java_com_voicenote_audiocapture_opus_OpusNativeBridge_nativeEncodeFrame(
        JNIEnv* env,
        jobject /* thiz */,
        jlong handle,
        jshortArray pcm16,
        jint offset,
        jint frameSize,
        jbyteArray outPacket) {
    auto* holder = reinterpret_cast<OpusEncoderHandle*>(handle);
    if (holder == nullptr || holder->encoder == nullptr) {
        throwIllegalState(env, "Opus encoder handle is closed");
        return -1;
    }
    if (pcm16 == nullptr || outPacket == nullptr) {
        throwIllegalArg(env, "Null buffer passed to nativeEncodeFrame");
        return -1;
    }
    if (offset < 0 || frameSize <= 0 || frameSize > 960) {
        throwIllegalArg(env, "Invalid offset or frameSize");
        return -1;
    }

    const jsize pcmLen = env->GetArrayLength(pcm16);
    const jint neededSamples = frameSize * holder->channels;
    if (offset + neededSamples > pcmLen) {
        throwIllegalArg(env, "PCM buffer smaller than offset + frameSize");
        return -1;
    }

    opus_int16 stackPcm[960 * 2];
    env->GetShortArrayRegion(pcm16, offset, neededSamples, stackPcm);
    if (env->ExceptionCheck()) {
        return -1;
    }

    unsigned char stackOut[4000];
    const jsize outCap = env->GetArrayLength(outPacket);
    const opus_int32 maxBytes = outCap < 4000 ? static_cast<opus_int32>(outCap) : 4000;
    const opus_int32 nBytes = opus_encode(holder->encoder, stackPcm, frameSize, stackOut, maxBytes);
    if (nBytes < 0) {
        throwIllegalState(env, opus_strerror(nBytes));
        return -1;
    }

    env->SetByteArrayRegion(outPacket, 0, nBytes, reinterpret_cast<const jbyte*>(stackOut));
    return static_cast<jint>(nBytes);
}

JNIEXPORT void JNICALL
Java_com_voicenote_audiocapture_opus_OpusNativeBridge_nativeDestroy(
        JNIEnv* /* env */,
        jobject /* thiz */,
        jlong handle) {
    auto* holder = reinterpret_cast<OpusEncoderHandle*>(handle);
    if (holder != nullptr) {
        if (holder->encoder != nullptr) {
            opus_encoder_destroy(holder->encoder);
            holder->encoder = nullptr;
        }
        delete holder;
    }
}

} // extern "C"
