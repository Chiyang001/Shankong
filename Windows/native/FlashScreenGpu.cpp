#include <windows.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <roapi.h>
#include <winstring.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <new>

template <class T> struct Com {
  T* ptr = nullptr;
  Com() = default;
  Com(const Com&) = delete;
  Com& operator=(const Com&) = delete;
  ~Com() { clear(); }
  void clear() {
    if (ptr) ptr->Release();
    ptr = nullptr;
  }
  T* operator->() const { return ptr; }
  T** out() { return &ptr; }
  explicit operator bool() const { return ptr != nullptr; }
};

// These vtable calls match the Windows Runtime interfaces in the Windows SDK.
template <class Method>
Method winrtMethod(IUnknown* object, size_t slot) {
  return reinterpret_cast<Method>((*reinterpret_cast<void***>(object))[slot]);
}

using FactoryMethod = HRESULT (WINAPI*)(IUnknown*);
using GetWinrtObject = HRESULT (WINAPI*)(IUnknown*, IUnknown**);
struct FrameSize { INT32 width, height; };
static constexpr GUID captureItemInterop{0x3628e81b,0x3cac,0x4c60,{0xb7,0xf4,0x23,0xce,0x0e,0x0c,0x33,0x56}};
static constexpr GUID captureItemId{0x79c3f95b,0x31f7,0x4ec2,{0xa4,0x64,0x63,0x2e,0xf5,0xd3,0x07,0x60}};
static constexpr GUID framePoolStatics2{0x589b103f,0x6bbc,0x5df5,{0xa9,0x91,0x02,0xe2,0x8b,0x3b,0x66,0xd5}};
static constexpr GUID captureSession2{0x2c39ae40,0x7d2e,0x5044,{0x80,0x4e,0x8b,0x67,0x99,0xd4,0xcf,0x9e}};
static constexpr GUID dxgiInterfaceAccess{0xa9b3d012,0x3df2,0x4ee3,{0xb8,0xd1,0x86,0x95,0xf4,0x57,0xd3,0xc1}};
static constexpr GUID closableId{0x30d5a829,0x7fa4,0x4026,{0x83,0xbb,0xd7,0x5b,0xae,0x4e,0xa9,0x9e}};

static HRESULT activationFactory(const wchar_t* name, REFIID iid, IUnknown** result) {
  HSTRING nameString = nullptr;
  HRESULT hr = WindowsCreateString(name, lstrlenW(name), &nameString);
  if (FAILED(hr)) return hr;
  hr = RoGetActivationFactory(nameString, iid, reinterpret_cast<void**>(result));
  WindowsDeleteString(nameString);
  return hr;
}

static void closeWinrt(IUnknown* object) {
  Com<IUnknown> closable;
  if (object && SUCCEEDED(object->QueryInterface(closableId, reinterpret_cast<void**>(closable.out()))))
    winrtMethod<FactoryMethod>(closable.ptr, 6)(closable.ptr);
}

struct Winrt {
  HRESULT status = RoInitialize(RO_INIT_MULTITHREADED);
  ~Winrt() { if (SUCCEEDED(status)) RoUninitialize(); }
};

struct FrameArrival final : IUnknown {
  HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  volatile LONG references = 1;
  ~FrameArrival() { if (event) CloseHandle(event); }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** result) override {
    if (!result) return E_POINTER;
    *result = nullptr;
    // TypedEventHandler<Direct3D11CaptureFramePool, IInspectable>, and IAgileObject.
    static constexpr GUID handlerId{0x51a947f7,0x79cf,0x5a3e,{0xa3,0xa5,0x12,0x89,0xcf,0xa6,0xdf,0xe8}};
    static constexpr GUID agile{0x94ea2b94,0xe9cc,0x49e0,{0xc0,0xff,0xee,0x64,0xca,0x8f,0x5b,0x90}};
    if (!IsEqualGUID(iid, IID_IUnknown) && !IsEqualGUID(iid, handlerId) && !IsEqualGUID(iid, agile))
      return E_NOINTERFACE;
    *result = static_cast<IUnknown*>(this);
    AddRef();
    return S_OK;
  }

  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&references); }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG count = InterlockedDecrement(&references);
    if (!count) delete this;
    return count;
  }

  virtual HRESULT STDMETHODCALLTYPE Invoke(IUnknown*, IUnknown*) {
    return SetEvent(event) ? S_OK : HRESULT_FROM_WIN32(GetLastError());
  }
};

struct Slot {
  Com<ID3D11Texture2D> texture;
  Com<ID3D11RenderTargetView> target;
  Com<IDXGIKeyedMutex> mutex;
  HANDLE local = nullptr, remote = nullptr;
  bool used = false;
};

struct Capture {
  Com<ID3D11Device> device;
  Com<ID3D11DeviceContext> context;
  Com<IUnknown> item;
  Com<IUnknown> pool;
  Com<IUnknown> session;
  Com<FrameArrival> arrival;
  // The callback only signals the waiting capture thread. The D3D11 context stays on this thread.
  INT64 arrivalToken = 0;
  bool observing = false;
  // Holding the frame keeps its capture-pool surface reserved through rendering.
  Com<IUnknown> activeFrame;
  Com<ID3D11Texture2D> activeTexture;
  Com<ID3D11ShaderResourceView> activeView;
  Com<ID3D11Texture2D> desktop;
  Com<ID3D11ShaderResourceView> image;
  Com<ID3D11VertexShader> vertex;
  Com<ID3D11PixelShader> pixel;
  Com<ID3D11SamplerState> sampler;
  std::array<Slot,4> slots;
  HANDLE parent = nullptr;
  HANDLE timer = CreateWaitableTimerExW(nullptr,nullptr,2,TIMER_MODIFY_STATE|SYNCHRONIZE);
  RECT bounds{};
  UINT width = 0, height = 0;
  bool haveImage = false;
  long long lastFrame = 0, due = 0, frequency = 0;
  int rate = 0;

  ~Capture() {
    if (observing) {
      using RemoveHandler = HRESULT (WINAPI*)(IUnknown*, INT64);
      winrtMethod<RemoveHandler>(pool.ptr, 9)(pool.ptr, arrivalToken);
    }
    activeTexture.clear();
    activeView.clear();
    closeWinrt(activeFrame.ptr);
    activeFrame.clear();
    closeWinrt(session.ptr);
    closeWinrt(pool.ptr);
    if (parent) {
      for (auto& slot : slots) {
        if (slot.remote) {
          HANDLE local = nullptr;
          if (DuplicateHandle(parent,slot.remote,GetCurrentProcess(),&local,0,FALSE,
              DUPLICATE_SAME_ACCESS|DUPLICATE_CLOSE_SOURCE)) CloseHandle(local);
        }
        if (slot.local) CloseHandle(slot.local);
      }
      CloseHandle(parent);
    }
    if (timer) CloseHandle(timer);
  }

  static long long counter() {
    LARGE_INTEGER value;
    QueryPerformanceCounter(&value);
    return value.QuadPart;
  }

  int open(RECT selected, UINT w, UINT h, DWORD pid, bool cursor) {
    bounds=selected; width=w; height=h;
    LARGE_INTEGER perf;
    QueryPerformanceFrequency(&perf);
    frequency=perf.QuadPart;
    parent=OpenProcess(PROCESS_DUP_HANDLE,FALSE,pid);
    if (!parent) return 2;

    POINT center{(bounds.left+bounds.right)/2,(bounds.top+bounds.bottom)/2};
    HMONITOR monitor=MonitorFromPoint(center,MONITOR_DEFAULTTONULL);
    if(!monitor)return 7;
    Com<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1),reinterpret_cast<void**>(factory.out())))) return 3;
    for (UINT ai=0; !device; ++ai) {
      Com<IDXGIAdapter1> adapter;
      if (FAILED(factory->EnumAdapters1(ai,adapter.out()))) break;
      for (UINT oi=0;;++oi) {
        Com<IDXGIOutput> output;
        if (FAILED(adapter->EnumOutputs(oi,output.out()))) break;
        DXGI_OUTPUT_DESC info{};
        if (FAILED(output->GetDesc(&info)) || !info.AttachedToDesktop || info.Monitor!=monitor) continue;
        RECT rect=info.DesktopCoordinates;
        if (std::abs(rect.left-bounds.left)>2 || std::abs(rect.top-bounds.top)>2 ||
            std::abs(rect.right-bounds.right)>2 || std::abs(rect.bottom-bounds.bottom)>2) continue;
        bounds=rect;
        if (FAILED(D3D11CreateDevice(adapter.ptr,D3D_DRIVER_TYPE_UNKNOWN,nullptr,D3D11_CREATE_DEVICE_BGRA_SUPPORT,
          nullptr,0,D3D11_SDK_VERSION,device.out(),nullptr,context.out()))) return 5;
        break;
      }
    }
    if (!device) return 7;
    Com<ID3D11Multithread> multithread;
    if (SUCCEEDED(device->QueryInterface(__uuidof(ID3D11Multithread),
        reinterpret_cast<void**>(multithread.out())))) multithread->SetMultithreadProtected(TRUE);
    static constexpr char shader[] =
      "struct V{float4 pos:SV_Position;float2 uv:TEXCOORD;};"
      "V vs(uint i:SV_VertexID){V v;float2 p=float2((i<<1)&2,i&2);v.uv=p;v.pos=float4(p*float2(2,-2)+float2(-1,1),0,1);return v;}"
      "Texture2D tex:register(t0);SamplerState samp:register(s0);"
      "float4 ps(V v):SV_Target{return float4(tex.SampleLevel(samp,v.uv,0).rgb,1);}";
    Com<ID3DBlob> vs,ps;
    if (FAILED(D3DCompile(shader,strlen(shader),nullptr,nullptr,nullptr,"vs","vs_4_0",0,0,vs.out(),nullptr)) ||
        FAILED(D3DCompile(shader,strlen(shader),nullptr,nullptr,nullptr,"ps","ps_4_0",0,0,ps.out(),nullptr))) return 8;
    if (FAILED(device->CreateVertexShader(vs->GetBufferPointer(),vs->GetBufferSize(),nullptr,vertex.out())) ||
        FAILED(device->CreatePixelShader(ps->GetBufferPointer(),ps->GetBufferSize(),nullptr,pixel.out()))) return 9;
    D3D11_SAMPLER_DESC sample{};
    sample.Filter=D3D11_FILTER_MIN_MAG_MIP_POINT;
    sample.AddressU=sample.AddressV=sample.AddressW=D3D11_TEXTURE_ADDRESS_CLAMP;
    if (FAILED(device->CreateSamplerState(&sample,sampler.out()))) return 10;

    D3D11_TEXTURE2D_DESC tex{};
    tex.Width=bounds.right-bounds.left; tex.Height=bounds.bottom-bounds.top;
    tex.MipLevels=tex.ArraySize=1; tex.Format=DXGI_FORMAT_B8G8R8A8_UNORM;
    tex.SampleDesc.Count=1; tex.BindFlags=D3D11_BIND_SHADER_RESOURCE;
    if (FAILED(device->CreateTexture2D(&tex,nullptr,desktop.out())) ||
        FAILED(device->CreateShaderResourceView(desktop.ptr,nullptr,image.out()))) return 11;
    tex.Width=width; tex.Height=height;
    tex.BindFlags|=D3D11_BIND_RENDER_TARGET;
    tex.MiscFlags=D3D11_RESOURCE_MISC_SHARED_NTHANDLE|D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    for (auto& slot:slots) {
      if (FAILED(device->CreateTexture2D(&tex,nullptr,slot.texture.out())) ||
          FAILED(device->CreateRenderTargetView(slot.texture.ptr,nullptr,slot.target.out())) ||
          FAILED(slot.texture->QueryInterface(__uuidof(IDXGIKeyedMutex),reinterpret_cast<void**>(slot.mutex.out())))) return 12;
      Com<IDXGIResource1> resource;
      if (FAILED(slot.texture->QueryInterface(__uuidof(IDXGIResource1),reinterpret_cast<void**>(resource.out()))) ||
          FAILED(resource->CreateSharedHandle(nullptr,DXGI_SHARED_RESOURCE_READ|DXGI_SHARED_RESOURCE_WRITE,nullptr,&slot.local))) return 13;
      if (!DuplicateHandle(GetCurrentProcess(),slot.local,parent,&slot.remote,0,FALSE,DUPLICATE_SAME_ACCESS)) return 14;
    }
    return startMonitor(monitor, cursor);
  }

  int startMonitor(HMONITOR monitor, bool cursor) {
    Com<IUnknown> factory, poolFactory, winrtDevice, sessionOptions;
    Com<IDXGIDevice> dxgiDevice;
    HRESULT hr = activationFactory(L"Windows.Graphics.Capture.GraphicsCaptureItem", captureItemInterop, factory.out());
    if (FAILED(hr)) { errorCode=hr; return 21; }
    using CreateForMonitor = HRESULT (WINAPI*)(IUnknown*, HMONITOR, REFIID, void**);
    hr = winrtMethod<CreateForMonitor>(factory.ptr, 4)(factory.ptr, monitor, captureItemId,
                                                      reinterpret_cast<void**>(item.out()));
    if (FAILED(hr)) { errorCode=hr; return 22; }
    FrameSize size{};
    using GetSize = HRESULT (WINAPI*)(IUnknown*, FrameSize*);
    hr = winrtMethod<GetSize>(item.ptr, 7)(item.ptr, &size);
    if (FAILED(hr) || size.width != bounds.right-bounds.left || size.height != bounds.bottom-bounds.top) {
      errorCode=hr; return 23;
    }
    using WrapDevice = HRESULT (WINAPI*)(IDXGIDevice*, IUnknown**);
    auto wrapDevice = reinterpret_cast<WrapDevice>(GetProcAddress(
        GetModuleHandleW(L"d3d11.dll"), "CreateDirect3D11DeviceFromDXGIDevice"));
    if (!wrapDevice) return 24;
    hr = device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(dxgiDevice.out()));
    if (SUCCEEDED(hr)) hr = wrapDevice(dxgiDevice.ptr, winrtDevice.out());
    if (FAILED(hr)) { errorCode=hr; return 25; }
    hr = activationFactory(L"Windows.Graphics.Capture.Direct3D11CaptureFramePool", framePoolStatics2, poolFactory.out());
    if (FAILED(hr)) { errorCode=hr; return 26; }
    using CreatePool = HRESULT (WINAPI*)(IUnknown*, IUnknown*, INT32, INT32, FrameSize, IUnknown**);
    hr = winrtMethod<CreatePool>(poolFactory.ptr, 6)(poolFactory.ptr, winrtDevice.ptr,
        DXGI_FORMAT_B8G8R8A8_UNORM, 3, size, pool.out());
    if (FAILED(hr)) { errorCode=hr; return 27; }
    using CreateSession = HRESULT (WINAPI*)(IUnknown*, IUnknown*, IUnknown**);
    hr = winrtMethod<CreateSession>(pool.ptr, 10)(pool.ptr, item.ptr, session.out());
    if (FAILED(hr)) { errorCode=hr; return 28; }
    hr = session->QueryInterface(captureSession2, reinterpret_cast<void**>(sessionOptions.out()));
    if (FAILED(hr)) { errorCode=hr; return 29; }
    using SetCursorCapture = HRESULT (WINAPI*)(IUnknown*, bool);
    hr = winrtMethod<SetCursorCapture>(sessionOptions.ptr, 7)(sessionOptions.ptr, cursor);
    if (FAILED(hr)) { errorCode=hr; return 30; }
    static constexpr GUID captureSession5{0x67c0ea62,0x1f85,0x5061,{0x92,0x5a,0x23,0x9b,0xe0,0xac,0x09,0xcb}};
    Com<IUnknown> timing;
    if (SUCCEEDED(session->QueryInterface(captureSession5, reinterpret_cast<void**>(timing.out())))) {
      // Let the capture pool report changes immediately. The negotiated rate is applied in run().
      using SetInterval = HRESULT (WINAPI*)(IUnknown*, LONGLONG);
      winrtMethod<SetInterval>(timing.ptr, 7)(timing.ptr, 0);
    }
    arrival.ptr = new (std::nothrow) FrameArrival;
    if (arrival && arrival->event) {
      using AddHandler = HRESULT (WINAPI*)(IUnknown*, IUnknown*, INT64*);
      hr = winrtMethod<AddHandler>(pool.ptr, 8)(pool.ptr, arrival.ptr, &arrivalToken);
      observing = SUCCEEDED(hr);
    }
    hr = winrtMethod<FactoryMethod>(session.ptr, 6)(session.ptr);
    if (FAILED(hr)) { errorCode=hr; return 31; }
    return 0;
  }

  HRESULT errorCode = S_OK;

  UINT pace(int fps) {
    auto now=counter(), interval=frequency/fps;
    if (rate!=fps||now-due>=interval) {rate=fps;due=now+interval;return 6;}
    long long before=due-now-frequency*6/1000;
    if (before>0) {
      LARGE_INTEGER relative;
      relative.QuadPart=-std::max(1LL,before*10000000/frequency);
      if (timer&&SetWaitableTimer(timer,&relative,0,nullptr,nullptr,FALSE)) WaitForSingleObject(timer,250);
      else Sleep(static_cast<DWORD>(std::max(1LL,before*1000/frequency)));
    }
    auto left=due-counter();
    due+=interval;
    return static_cast<UINT>(std::clamp(left*1000/frequency,0LL,6LL));
  }

  void waitForFrame() {
    LARGE_INTEGER relative{};
    relative.QuadPart = -10000;
    if (timer && SetWaitableTimer(timer, &relative, 0, nullptr, nullptr, FALSE))
      WaitForSingleObject(timer, 18);
    else
      Sleep(1);
  }

  int acquire(UINT wait) {
    const auto deadline = counter() + frequency * (haveImage ? wait : 120) / 1000;
    Com<IUnknown> older, latest;
    auto nextFrame = winrtMethod<GetWinrtObject>(pool.ptr, 7);
    do {
      HRESULT hr = nextFrame(pool.ptr, older.out());
      if (FAILED(hr)) { errorCode=hr; return -1; }
      if (older) break;
      const auto left = deadline - counter();
      if (left <= 0) return 0;
      if (observing) {
        DWORD timeout = static_cast<DWORD>((left * 1000 + frequency - 1) / frequency);
        DWORD arrived = WaitForSingleObject(arrival->event, timeout);
        if (arrived == WAIT_FAILED) {errorCode=HRESULT_FROM_WIN32(GetLastError());return -6;}
      } else {
        waitForFrame();
      }
    } while (true);

    // At most two buffers can be ready while the previous frame is retained.
    HRESULT hr = nextFrame(pool.ptr, latest.out());
    if (FAILED(hr)) { errorCode=hr; return -2; }
    if (latest) closeWinrt(older.ptr);
    auto& newest = latest ? latest : older;
    IUnknown* frame = newest.ptr;
    Com<IUnknown> surface, access;
    Com<ID3D11Texture2D> source;
    hr = winrtMethod<GetWinrtObject>(frame, 6)(frame, surface.out());
    if (SUCCEEDED(hr)) hr = surface->QueryInterface(dxgiInterfaceAccess, reinterpret_cast<void**>(access.out()));
    using GetInterface = HRESULT (WINAPI*)(IUnknown*, REFIID, void**);
    if (SUCCEEDED(hr)) hr = winrtMethod<GetInterface>(access.ptr, 3)(access.ptr,
        __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(source.out()));
    if (FAILED(hr)) { errorCode=hr; return -4; }
    D3D11_TEXTURE2D_DESC texture{};
    source->GetDesc(&texture);
    if (texture.Width != (UINT)(bounds.right-bounds.left) ||
        texture.Height != (UINT)(bounds.bottom-bounds.top)) return -5;
    const bool scaling = texture.Width != width || texture.Height != height;
    Com<ID3D11ShaderResourceView> view;
    if (scaling && (texture.BindFlags & D3D11_BIND_SHADER_RESOURCE))
      device->CreateShaderResourceView(source.ptr, nullptr, view.out());
    activeTexture.clear();
    activeView.clear();
    closeWinrt(activeFrame.ptr);
    activeFrame.clear();
    if (!scaling || view) {
      std::swap(activeFrame.ptr, newest.ptr);
      if (scaling) std::swap(activeView.ptr, view.ptr);
      else std::swap(activeTexture.ptr, source.ptr);
    } else {
      context->CopyResource(desktop.ptr, source.ptr);
    }
    haveImage = true;
    return 1;
  }

  bool render(Slot& slot) {
    if (slot.mutex->AcquireSync(0,4)!=S_OK) return false;
    if (activeTexture) {
      context->CopyResource(slot.texture.ptr, activeTexture.ptr);
    } else {
      D3D11_VIEWPORT viewport{0,0,(float)width,(float)height,0,1};
      context->RSSetViewports(1,&viewport);
      context->OMSetRenderTargets(1,&slot.target.ptr,nullptr);
      context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
      context->VSSetShader(vertex.ptr,nullptr,0);
      context->PSSetShader(pixel.ptr,nullptr,0);
      ID3D11ShaderResourceView* view = activeView ? activeView.ptr : image.ptr;
      context->PSSetShaderResources(0,1,&view);
      context->PSSetSamplers(0,1,&sampler.ptr);
      context->Draw(3,0);
      view=nullptr;
      context->PSSetShaderResources(0,1,&view);
      ID3D11RenderTargetView* none=nullptr;
      context->OMSetRenderTargets(1,&none,nullptr);
    }
    context->Flush();
    return SUCCEEDED(slot.mutex->ReleaseSync(0));
  }

  unsigned long captureCode() const { return static_cast<unsigned long>(errorCode); }

  int run() {
    char line[64];
    while(std::fgets(line,sizeof(line),stdin)) {
      char op=0;
      int first=0,second=0;
      const int count=std::sscanf(line,"%c %d %d",&op,&first,&second);
      if(count==1&&op=='q') break;
      if(count==2&&op=='f'&&first>=0&&first<(int)slots.size()){slots[first].used=false;continue;}
      if(count!=3||op!='r'||first<15||first>144) return 15;
      UINT deadlineWait = pace(first);
      // Give an arriving desktop change priority over sending a heartbeat copy.
      if (observing) deadlineWait = std::max(deadlineWait, static_cast<UINT>(1000 / first + 2));
      const int changed=acquire(deadlineWait);
      if(changed<0){std::printf("error acquire %d 0x%08lx\n",changed,captureCode());std::fflush(stdout);return 16;}
      if (!haveImage||(!changed&&second&&counter()-lastFrame<frequency*3/10)) std::puts("idle");
      else {
        auto it=std::find_if(slots.begin(),slots.end(),[](const Slot& s){return !s.used;});
        if(it==slots.end()) std::puts("busy");
        else if(!render(*it)){std::puts("error render");std::fflush(stdout);return 17;}
        else{
          it->used=true;
          lastFrame=counter();
          std::printf("frame %d %llu\n",int(it-slots.begin()),(unsigned long long)(uintptr_t)it->remote);
        }
      }
      std::fflush(stdout);
    }
    return 0;
  }
};

int main(int argc,char** argv) {
  // The parent provides the approved physical display bounds and the encoded size.
  if(argc!=8 && (argc!=9 || std::strcmp(argv[8],"1")!=0)) return 1;
  auto dpi = reinterpret_cast<BOOL (WINAPI*)(HANDLE)>(GetProcAddress(GetModuleHandleW(L"user32.dll"),"SetProcessDpiAwarenessContext"));
  if (dpi) dpi(reinterpret_cast<HANDLE>(-4));
  const DWORD pid=std::strtoul(argv[1],nullptr,10);
  const LONG x=std::strtol(argv[2],nullptr,10), y=std::strtol(argv[3],nullptr,10);
  const LONG w=std::strtol(argv[4],nullptr,10), h=std::strtol(argv[5],nullptr,10);
  const LONG outW=std::strtol(argv[6],nullptr,10), outH=std::strtol(argv[7],nullptr,10);
  if(!pid||w<2||h<2||std::min(outW,outH)<2||std::min(outW,outH)>2160||std::max(outW,outH)>3840) return 1;
  Winrt winrt;
  if (FAILED(winrt.status)) return 20;
  Capture capture;
  int error=capture.open(RECT{x,y,x+w,y+h},outW,outH,pid,argc==9);
  if(error){std::printf("error init %d 0x%08lx\n",error,capture.captureCode());std::fflush(stdout);return error;}
  return capture.run();
}
