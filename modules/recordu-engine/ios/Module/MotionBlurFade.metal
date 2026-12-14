#include <metal_stdlib>
using namespace metal;

struct MotionBlurFadeUniforms {
    float weights[6];
    float fadeFactor;
    int activeFrames;
};

kernel void motionBlurAndFadeKernel(
    texture2d<float, access::read> tex0 [[texture(0)]],
    texture2d<float, access::read> hist0 [[texture(1)]],
    texture2d<float, access::read> hist1 [[texture(2)]],
    texture2d<float, access::read> hist2 [[texture(3)]],
    texture2d<float, access::read> hist3 [[texture(4)]],
    texture2d<float, access::read> hist4 [[texture(5)]],
    texture2d<float, access::write> outTex [[texture(6)]],
    constant MotionBlurFadeUniforms &u [[buffer(0)]],
    uint2 gid [[thread_position_in_grid]]
) {
    if (gid.x >= outTex.get_width() || gid.y >= outTex.get_height()) {
        return;
    }

    float4 accum = tex0.read(gid) * u.weights[0];
    if (u.activeFrames > 1) accum += hist0.read(gid) * u.weights[1];
    if (u.activeFrames > 2) accum += hist1.read(gid) * u.weights[2];
    if (u.activeFrames > 3) accum += hist2.read(gid) * u.weights[3];
    if (u.activeFrames > 4) accum += hist3.read(gid) * u.weights[4];
    if (u.activeFrames > 5) accum += hist4.read(gid) * u.weights[5];

    float4 faded = float4(accum.rgb * u.fadeFactor, accum.a);
    outTex.write(faded, gid);
}
