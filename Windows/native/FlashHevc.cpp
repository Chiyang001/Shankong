// Reads tightly packed NV12 frames from stdin. Each stdout record is one HEVC
// access unit, prefixed with its little-endian uint32 byte length.
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <codecapi.h>
#include <wrl/client.h>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <io.h>
#include <mutex>
#include <vector>
#include <string>
using Microsoft::WRL::ComPtr;

static void check(HRESULT hr, const char* operation) {
    if (FAILED(hr)) {
        std::fprintf(stderr, "%s: 0x%08lx\n", operation, (unsigned long)hr);
        throw hr;
    }
}
#define CHECK(call) check((call), #call)

class SampleSink final : public IMFSampleGrabberSinkCallback {
    LONG refs = 1;
    std::mutex output;
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override {
        if (!result) return E_POINTER;
        *result = nullptr;
        if (id != IID_IUnknown && id != __uuidof(IMFClockStateSink) &&
            id != __uuidof(IMFSampleGrabberSinkCallback)) return E_NOINTERFACE;
        *result = static_cast<IMFSampleGrabberSinkCallback*>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG remaining = InterlockedDecrement(&refs);
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE OnClockStart(MFTIME, LONGLONG) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnClockStop(MFTIME) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnClockPause(MFTIME) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnClockRestart(MFTIME) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnClockSetRate(MFTIME, float) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnSetPresentationClock(IMFPresentationClock*) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnShutdown() override { return S_OK; }

    HRESULT STDMETHODCALLTYPE OnProcessSample(REFGUID, DWORD, LONGLONG, LONGLONG,
                                              const BYTE* bytes, DWORD size) override {
        if (!size || size > 4 * 1024 * 1024) return E_FAIL;
        std::lock_guard<std::mutex> lock(output);
        if (fwrite(&size, sizeof(size), 1, stdout) != 1 ||
            fwrite(bytes, 1, size, stdout) != size || fflush(stdout)) return E_FAIL;
        return S_OK;
    }
};

static ComPtr<IMFMediaType> videoType(const GUID& format, int width, int height, int fps) {
    ComPtr<IMFMediaType> type;
    CHECK(MFCreateMediaType(&type));
    CHECK(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
    CHECK(type->SetGUID(MF_MT_SUBTYPE, format));
    CHECK(MFSetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, width, height));
    CHECK(MFSetAttributeRatio(type.Get(), MF_MT_FRAME_RATE, fps, 1));
    CHECK(MFSetAttributeRatio(type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1));
    CHECK(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
    return type;
}

static void toNv12(const BYTE* src, BYTE* dst, int width, int height, bool rgb) {
    int pixels = width * height;
    BYTE* uv = dst + pixels;
    if (!rgb) {
        memcpy(dst, src, pixels);
        for (int i = 0; i < pixels / 4; ++i) {
            *uv++ = src[pixels + i];
            *uv++ = src[pixels + pixels / 4 + i];
        }
        return;
    }
    // RGBX is sRGB. Produce limited-range BT.709 NV12, averaging 2x2 chroma.
    for (int y = 0; y < height; y += 2) {
        for (int x = 0; x < width; x += 2) {
            int r = 0, g = 0, b = 0;
            for (int dy = 0; dy < 2; ++dy) for (int dx = 0; dx < 2; ++dx) {
                int at = (y + dy) * width + x + dx;
                const BYTE* p = src + at * 4;
                dst[at] = BYTE(16 + ((47*p[0] + 157*p[1] + 16*p[2] + 128) >> 8));
                r += p[0]; g += p[1]; b += p[2];
            }
            *uv++ = BYTE(128 + ((-26*r - 86*g + 112*b + 512) >> 10));
            *uv++ = BYTE(128 + ((112*r - 102*g - 10*b + 512) >> 10));
        }
    }
}

static void encode(int width, int height, int fps, int bitrate, const std::string& format, bool lowLatency) {
    auto output = videoType(MFVideoFormat_HEVC, width, height, fps);
    CHECK(output->SetUINT32(MF_MT_AVG_BITRATE, bitrate));
    CHECK(output->SetUINT32(MF_MT_MPEG2_PROFILE, 1)); // HEVC Main, 8-bit 4:2:0.
    auto input = videoType(MFVideoFormat_NV12, width, height, fps);
    CHECK(input->SetUINT32(MF_MT_DEFAULT_STRIDE, width));

    ComPtr<IMFSampleGrabberSinkCallback> callback;
    callback.Attach(new SampleSink());
    ComPtr<IMFActivate> activate;
    CHECK(MFCreateSampleGrabberSinkActivate(output.Get(), callback.Get(), &activate));
    CHECK(activate->SetUINT32(MF_SAMPLEGRABBERSINK_IGNORE_CLOCK, TRUE));
    ComPtr<IMFMediaSink> sink;
    CHECK(activate->ActivateObject(IID_PPV_ARGS(&sink)));
    ComPtr<IMFAttributes> options;
    CHECK(MFCreateAttributes(&options, 3));
    CHECK(options->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE));
    CHECK(options->SetUINT32(CODECAPI_AVLowLatencyMode, TRUE));
    if (lowLatency) {
        CHECK(options->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE));
    }
    ComPtr<IMFSinkWriter> writer;
    CHECK(MFCreateSinkWriterFromMediaSink(sink.Get(), options.Get(), &writer));
    ComPtr<IMFAttributes> encoder;
    CHECK(MFCreateAttributes(&encoder, 3));
    CHECK(encoder->SetUINT32(CODECAPI_AVEncMPVDefaultBPictureCount, 0));
    CHECK(encoder->SetUINT32(CODECAPI_AVEncMPVGOPSize, fps));
    CHECK(writer->SetInputMediaType(0, input.Get(), encoder.Get()));
    CHECK(writer->BeginWriting());
    const DWORD size = width * height * 3 / 2;
    std::vector<BYTE> scratch(format == "NV12" ? 0 : format == "RGBX" ? width * height * 4 : size);
    for (LONGLONG index = 0;; ++index) {
        ComPtr<IMFMediaBuffer> buffer;
        CHECK(MFCreateMemoryBuffer(size, &buffer));
        BYTE* bytes = nullptr;
        CHECK(buffer->Lock(&bytes, nullptr, nullptr));
        size_t expected = scratch.empty() ? size : scratch.size();
        size_t read = fread(scratch.empty() ? bytes : scratch.data(), 1, expected, stdin);
        if (read == expected && !scratch.empty()) toNv12(scratch.data(), bytes, width, height, format == "RGBX");
        CHECK(buffer->Unlock());
        if (!read && feof(stdin)) break;
        if (read != expected) throw E_FAIL;
        CHECK(buffer->SetCurrentLength(size));
        ComPtr<IMFSample> sample;
        CHECK(MFCreateSample(&sample));
        CHECK(sample->AddBuffer(buffer.Get()));
        const LONGLONG time = index * 10000000 / fps;
        CHECK(sample->SetSampleTime(time));
        CHECK(sample->SetSampleDuration((index + 1) * 10000000 / fps - time));
        CHECK(writer->WriteSample(0, sample.Get()));
    }
    CHECK(writer->Finalize());
    CHECK(sink->Shutdown());
}

int main(int argc, char** argv) {
    const bool lowLatency = argc == 7 && std::string(argv[6]) == "low-latency";
    if (argc != 6 && !lowLatency) return 2;
    std::string format = argv[5];
    if (format != "I420" && format != "NV12" && format != "RGBX") return 2;
    int w = atoi(argv[1]), h = atoi(argv[2]), fps = atoi(argv[3]), bitrate = atoi(argv[4]);
    if (w < 2 || h < 2 || ((w | h) & 1) || w > 3840 || h > 3840 ||
        w * h > 3840 * 2160 || fps < 1 || fps > 144 || bitrate < 100000 || bitrate > 120000000) return 2;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
    if (FAILED(MFStartup(MF_VERSION))) { CoUninitialize(); return 1; }
    int result = 0;
    try { encode(w, h, fps, bitrate, format, lowLatency); } catch (HRESULT) { result = 1; }
    MFShutdown();
    CoUninitialize();
    return result;
}
