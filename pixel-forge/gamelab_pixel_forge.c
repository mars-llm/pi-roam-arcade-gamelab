/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
 *
 * Arcade GameLab Pixel Forge — Zero-Dependency C99 -> WebAssembly SIMD128 Asset Kernel
 *
 * Single ~11 KB WASM SIMD128 kernel powering two pixel-art engines:
 *   1. `infer_autotile(...)`   : 49.8 KB QAT-INT4 Tileable 16x16 Autotile Generator (8 semantic roles)
 *   2. `infer_anim_frame(...)` : 57.5 KB QAT-INT4 Skip-Conditioned Anchor-to-Frame 16x16 Animator
 *
 * Zero libc, zero heap, zero stack arrays (0 R_WASM_ relocations), explicit wasm_i32x4_dot_i16x8 SIMD128
 * with portable C99 fallback. Fits in 256 KB linear RAM (4 WASM pages) for both models simultaneously.
 */

#include <stdint.h>

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

static inline __attribute__((always_inline)) float relu_f(float x) {
    return x > 0.0f ? x : 0.0f;
}

static inline __attribute__((always_inline)) float quantize_f32_to_u8(
    const float* __restrict src,
    uint8_t* __restrict dst,
    int n,
    float max_val
) {
    if (max_val <= 1e-8f) {
        for (int i = 0; i < n; i++) dst[i] = 0;
        return 0.0f;
    }
    const float inv = 255.0f / max_val;
    for (int i = 0; i < n; i++) {
        int q = (int)(src[i] * inv + 0.5f);
        if (q > 255) q = 255;
        dst[i] = (uint8_t)q;
    }
    return max_val * (1.0f / 255.0f);
}

#ifdef __wasm_simd128__
static inline __attribute__((always_inline)) int32_t hsum_i32x4(v128_t v) {
    return wasm_i32x4_extract_lane(v, 0)
         + wasm_i32x4_extract_lane(v, 1)
         + wasm_i32x4_extract_lane(v, 2)
         + wasm_i32x4_extract_lane(v, 3);
}

static inline __attribute__((always_inline)) v128_t mac16_u8_i4(
    v128_t acc,
    const uint8_t* __restrict act16,
    const uint8_t* __restrict w8
) {
    v128_t a16 = wasm_v128_load(act16);
    v128_t alo = wasm_u16x8_extend_low_u8x16(a16);
    v128_t ahi = wasm_u16x8_extend_high_u8x16(a16);
    v128_t p8  = wasm_v128_load64_zero(w8);
    v128_t lo8 = wasm_i8x16_shr(wasm_i8x16_shl(p8, 4), 4);
    v128_t hi8 = wasm_i8x16_shr(p8, 4);
    acc = wasm_i32x4_add(acc, wasm_i32x4_dot_i16x8(alo, wasm_i16x8_extend_low_i8x16(lo8)));
    acc = wasm_i32x4_add(acc, wasm_i32x4_dot_i16x8(ahi, wasm_i16x8_extend_low_i8x16(hi8)));
    return acc;
}

static inline __attribute__((always_inline)) v128_t mac16_u8_i8(
    v128_t acc,
    const uint8_t* __restrict act16,
    const int8_t* __restrict w16
) {
    v128_t a16 = wasm_v128_load(act16);
    v128_t wv  = wasm_v128_load(w16);
    acc = wasm_i32x4_add(acc, wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(a16),  wasm_i16x8_extend_low_i8x16(wv)));
    acc = wasm_i32x4_add(acc, wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(a16), wasm_i16x8_extend_high_i8x16(wv)));
    return acc;
}
#endif

static inline __attribute__((always_inline)) int32_t dot_u8_i4(
    const uint8_t* __restrict a,
    const uint8_t* __restrict w,
    int n
) {
#ifdef __wasm_simd128__
    v128_t acc = wasm_i32x4_splat(0);
    for (int i = 0; i < n; i += 16) {
        acc = mac16_u8_i4(acc, a + i, w + (i >> 1));
    }
    return hsum_i32x4(acc);
#else
    int32_t acc = 0;
    for (int i = 0; i < n; i += 16) {
        const uint8_t* wb = w + (i >> 1);
        for (int k = 0; k < 8; k++) {
            uint8_t b = wb[k];
            acc += (int32_t)a[i + k] * ((int)(int8_t)(b << 4) >> 4)
                 + (int32_t)a[i + k + 8] * ((int)(int8_t)b >> 4);
        }
    }
    return acc;
#endif
}

static inline __attribute__((always_inline)) int32_t dot_u8_i8(
    const uint8_t* __restrict a,
    const int8_t* __restrict w,
    int n
) {
#ifdef __wasm_simd128__
    v128_t acc = wasm_i32x4_splat(0);
    for (int i = 0; i < n; i += 16) {
        acc = mac16_u8_i8(acc, a + i, w + i);
    }
    return hsum_i32x4(acc);
#else
    int32_t acc = 0;
    for (int i = 0; i < n; i++) acc += (int32_t)a[i] * (int32_t)w[i];
    return acc;
#endif
}

static inline __attribute__((always_inline)) float dot_f32_i4(
    const float* __restrict x,
    const uint8_t* __restrict w,
    int n
) {
    float acc = 0.0f;
    for (int i = 0; i < n; i += 16) {
        const uint8_t* wb = w + (i >> 1);
        for (int k = 0; k < 8; k++) {
            uint8_t b = wb[k];
            acc += x[i + k] * (float)((int)(int8_t)(b << 4) >> 4)
                 + x[i + k + 8] * (float)((int)(int8_t)b >> 4);
        }
    }
    return acc;
}

/* ConvTranspose2d 4x4 stride=2 pad=1 (NHWC, UINT8 act x INT4 weights, ReLU -> UINT8) */
static inline __attribute__((always_inline)) float deconv4x4_s2_u8_i4(
    const uint8_t* __restrict in_u8,
    float in_scale,
    uint8_t* __restrict out_u8,
    float* __restrict tmp_f32,
    const uint8_t* __restrict wq,
    const float* __restrict sc,
    const float* __restrict bi,
    int in_h, int in_w, int in_c, int out_c
) {
    const int out_h = in_h << 1;
    const int out_w = in_w << 1;
    const int half_ic = in_c >> 1;
    const int w_oc_stride = half_ic << 4;
    float mx = 0.0f;

    for (int oy = 0; oy < out_h; oy++) {
        const int ky0 = (oy + 1) & 1, ky1 = ky0 + 2;
        const int iy0 = (oy + 1 - ky0) >> 1, iy1 = (oy + 1 - ky1) >> 1;
        const int vy0 = (iy0 >= 0 && iy0 < in_h), vy1 = (iy1 >= 0 && iy1 < in_h);
        for (int ox = 0; ox < out_w; ox++) {
            const int kx0 = (ox + 1) & 1, kx1 = kx0 + 2;
            const int ix0 = (ox + 1 - kx0) >> 1, ix1 = (ox + 1 - kx1) >> 1;
            const int vx0 = (ix0 >= 0 && ix0 < in_w), vx1 = (ix1 >= 0 && ix1 < in_w);
            float* dst = tmp_f32 + (oy * out_w + ox) * out_c;

            for (int oc = 0; oc < out_c; oc++) {
                const uint8_t* wb = wq + oc * w_oc_stride;
                int32_t acc = 0;
                if (vy0 && vx0) acc += dot_u8_i4(in_u8 + (iy0 * in_w + ix0) * in_c, wb + (ky0 * 4 + kx0) * half_ic, in_c);
                if (vy0 && vx1) acc += dot_u8_i4(in_u8 + (iy0 * in_w + ix1) * in_c, wb + (ky0 * 4 + kx1) * half_ic, in_c);
                if (vy1 && vx0) acc += dot_u8_i4(in_u8 + (iy1 * in_w + ix0) * in_c, wb + (ky1 * 4 + kx0) * half_ic, in_c);
                if (vy1 && vx1) acc += dot_u8_i4(in_u8 + (iy1 * in_w + ix1) * in_c, wb + (ky1 * 4 + kx1) * half_ic, in_c);
                float v = relu_f((float)acc * (in_scale * sc[oc]) + bi[oc]);
                dst[oc] = v;
                if (v > mx) mx = v;
            }
        }
    }
    return quantize_f32_to_u8(tmp_f32, out_u8, out_h * out_w * out_c, mx);
}

/* Conv2d 3x3 stride=1 pad=1 (NHWC, single UINT8 input x INT4 or INT8 weights, ReLU -> UINT8) */
static inline __attribute__((always_inline)) float conv3x3_s1_u8(
    const uint8_t* __restrict in_u8,
    float in_scale,
    uint8_t* __restrict out_u8,
    float* __restrict tmp_f32,
    const uint8_t* __restrict wq,
    const float* __restrict sc,
    const float* __restrict bi,
    int h, int w, int in_c, int out_c,
    int is_int8
) {
    const int tap_bytes = is_int8 ? in_c : (in_c >> 1);
    const int w_oc_stride = 9 * tap_bytes;
    float mx = 0.0f;

    for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
            float* dst = tmp_f32 + (y * w + x) * out_c;
            for (int oc = 0; oc < out_c; oc++) {
                const uint8_t* wb = wq + oc * w_oc_stride;
                int32_t acc = 0;
                for (int ky = 0; ky < 3; ky++) {
                    int iy = y + ky - 1;
                    if (iy < 0 || iy >= h) continue;
                    for (int kx = 0; kx < 3; kx++) {
                        int ix = x + kx - 1;
                        if (ix < 0 || ix >= w) continue;
                        const uint8_t* ap = in_u8 + (iy * w + ix) * in_c;
                        const uint8_t* wp = wb + (ky * 3 + kx) * tap_bytes;
                        acc += is_int8 ? dot_u8_i8(ap, (const int8_t*)wp, in_c) : dot_u8_i4(ap, wp, in_c);
                    }
                }
                float v = relu_f((float)acc * (in_scale * sc[oc]) + bi[oc]);
                dst[oc] = v;
                if (v > mx) mx = v;
            }
        }
    }
    return quantize_f32_to_u8(tmp_f32, out_u8, h * w * out_c, mx);
}

/* Conv2d 4x4 stride=2 pad=1 (NHWC, UINT8 input x INT4 weights, ReLU -> UINT8) */
static inline __attribute__((always_inline)) float conv4x4_s2_u8_i4(
    const uint8_t* __restrict in_u8,
    float in_scale,
    uint8_t* __restrict out_u8,
    float* __restrict tmp_f32,
    const uint8_t* __restrict wq,
    const float* __restrict sc,
    const float* __restrict bi,
    int in_h, int in_w, int in_c, int out_c
) {
    const int out_h = in_h >> 1;
    const int out_w = in_w >> 1;
    const int tap_bytes = in_c >> 1;
    const int w_oc_stride = 16 * tap_bytes;
    float mx = 0.0f;

    for (int oy = 0; oy < out_h; oy++) {
        const int y_base = (oy << 1) - 1;
        for (int ox = 0; ox < out_w; ox++) {
            const int x_base = (ox << 1) - 1;
            float* dst = tmp_f32 + (oy * out_w + ox) * out_c;
            for (int oc = 0; oc < out_c; oc++) {
                const uint8_t* wb = wq + oc * w_oc_stride;
                int32_t acc = 0;
                for (int ky = 0; ky < 4; ky++) {
                    int iy = y_base + ky;
                    if (iy < 0 || iy >= in_h) continue;
                    for (int kx = 0; kx < 4; kx++) {
                        int ix = x_base + kx;
                        if (ix < 0 || ix >= in_w) continue;
                        acc += dot_u8_i4(in_u8 + (iy * in_w + ix) * in_c, wb + (ky * 4 + kx) * tap_bytes, in_c);
                    }
                }
                float v = relu_f((float)acc * (in_scale * sc[oc]) + bi[oc]);
                dst[oc] = v;
                if (v > mx) mx = v;
            }
        }
    }
    return quantize_f32_to_u8(tmp_f32, out_u8, out_h * out_w * out_c, mx);
}

/*
 * EXPORT 1: Tileable 16x16 Autotile Generator (AT40 binary = 49.8 KB)
 *   - inp32      : float[32] = [z(16), mask(4), mat_oh(6), pad(6=0)]
 *   - weights    : uint8_t[51024] (AT40)
 *   - scratch    : uint8_t[16384] (16 KB, 16-byte aligned)
 *   - out_16x16  : uint8_t[256]   (semantic role IDs 0..7)
 */
__attribute__((export_name("infer_autotile")))
void infer_autotile(
    const float* __restrict inp32,
    const uint8_t* __restrict weights_bin,
    uint8_t* __restrict scratch,
    uint8_t* __restrict out_16x16
) {
    const uint8_t* ptr = weights_bin + 16;

    const float*   fc0_s = (const float*)ptr; ptr += 48 * 4;
    const float*   fc0_b = (const float*)ptr; ptr += 48 * 4;
    const uint8_t* fc0_w = ptr;               ptr += 48 * 16; /* 32/2 = 16 B/row */

    const float*   fc1_s = (const float*)ptr; ptr += 256 * 4;
    const float*   fc1_b = (const float*)ptr; ptr += 256 * 4;
    const uint8_t* fc1_w = ptr;               ptr += 256 * 24; /* 48/2 = 24 B/row */

    const float*   d0_s  = (const float*)ptr; ptr += 48 * 4;
    const float*   d0_b  = (const float*)ptr; ptr += 48 * 4;
    const uint8_t* d0_w  = ptr;               ptr += 48 * 16 * 32; /* 64/2 = 32 B/tap */

    const float*   d1_s  = (const float*)ptr; ptr += 32 * 4;
    const float*   d1_b  = (const float*)ptr; ptr += 32 * 4;
    const uint8_t* d1_w  = ptr;               ptr += 32 * 16 * 24; /* 48/2 = 24 B/tap */

    const float*   d2_s  = (const float*)ptr; ptr += 8 * 4;
    const float*   d2_b  = (const float*)ptr; ptr += 8 * 4;
    const int8_t*  d2_w  = (const int8_t*)ptr; /* 8 * 16 * 32 = 4096 B INT8 */

    float*   tmp = (float*)scratch;       /* 0..8191 (2048 floats) */
    uint8_t* ba  = scratch + 8192;        /* 8192..10239 (2048 u8) */
    uint8_t* bb  = scratch + 10240;       /* 10240..12287 (2048 u8) */

    /* fc0: 32 -> 48 */
    float mx = 0.0f;
    for (int o = 0; o < 48; o++) {
        float v = relu_f(dot_f32_i4(inp32, fc0_w + o * 16, 32) * fc0_s[o] + fc0_b[o]);
        tmp[o] = v; if (v > mx) mx = v;
    }
    float sc = quantize_f32_to_u8(tmp, ba, 48, mx);

    /* fc1: 48 -> 256 (2x2x64 NHWC) */
    mx = 0.0f;
    for (int o = 0; o < 256; o++) {
        float v = relu_f((float)dot_u8_i4(ba, fc1_w + o * 24, 48) * (sc * fc1_s[o]) + fc1_b[o]);
        tmp[o] = v; if (v > mx) mx = v;
    }
    sc = quantize_f32_to_u8(tmp, bb, 256, mx);

    /* d0 (2x2x64 -> 4x4x48) & d1 (4x4x48 -> 8x8x32) */
    sc = deconv4x4_s2_u8_i4(bb, sc, ba, tmp, d0_w, d0_s, d0_b, 2, 2, 64, 48);
    sc = deconv4x4_s2_u8_i4(ba, sc, bb, tmp, d1_w, d1_s, d1_b, 4, 4, 48, 32);

    /* d2 (8x8x32 -> 16x16x8, INT8 fused argmax) */
    const int w2_stride = 16 * 32;
    for (int oy = 0; oy < 16; oy++) {
        const int ky0 = (oy + 1) & 1, ky1 = ky0 + 2;
        const int iy0 = (oy + 1 - ky0) >> 1, iy1 = (oy + 1 - ky1) >> 1;
        const int vy0 = (iy0 >= 0 && iy0 < 8), vy1 = (iy1 >= 0 && iy1 < 8);
        for (int ox = 0; ox < 16; ox++) {
            const int kx0 = (ox + 1) & 1, kx1 = kx0 + 2;
            const int ix0 = (ox + 1 - kx0) >> 1, ix1 = (ox + 1 - kx1) >> 1;
            const int vx0 = (ix0 >= 0 && ix0 < 8), vx1 = (ix1 >= 0 && ix1 < 8);
            uint8_t best_id = 0;
            float best_val = -1e30f;
            for (int oc = 0; oc < 8; oc++) {
                const int8_t* wb = d2_w + oc * w2_stride;
                int32_t acc = 0;
                if (vy0 && vx0) acc += dot_u8_i8(bb + (iy0 * 8 + ix0) * 32, wb + (ky0 * 4 + kx0) * 32, 32);
                if (vy0 && vx1) acc += dot_u8_i8(bb + (iy0 * 8 + ix1) * 32, wb + (ky0 * 4 + kx1) * 32, 32);
                if (vy1 && vx0) acc += dot_u8_i8(bb + (iy1 * 8 + ix0) * 32, wb + (ky1 * 4 + kx0) * 32, 32);
                if (vy1 && vx1) acc += dot_u8_i8(bb + (iy1 * 8 + ix1) * 32, wb + (ky1 * 4 + kx1) * 32, 32);
                float val = (float)acc * (sc * d2_s[oc]) + d2_b[oc];
                if (val > best_val) { best_val = val; best_id = (uint8_t)oc; }
            }
            out_16x16[oy * 16 + ox] = best_id;
        }
    }
}

/*
 * EXPORT 2: Skip-Conditioned Anchor-to-Frame 16x16 Sprite Animator (AN40 binary = 57.5 KB)
 *   - idle_16x16 : uint8_t[256] (semantic role IDs 0..7)
 *   - action_id  : int (0=WALK, 1=JUMP, 2=ATTACK)
 *   - phase_id   : int (0..3)
 *   - weights    : uint8_t[~60000] (AN40)
 *   - scratch    : uint8_t[32768] (32 KB, 16-byte aligned)
 *   - out_16x16  : uint8_t[256]
 */
__attribute__((export_name("infer_anim_frame")))
void infer_anim_frame(
    const uint8_t* __restrict idle_16x16,
    int action_id,
    int phase_id,
    const uint8_t* __restrict weights_bin,
    uint8_t* __restrict scratch,
    uint8_t* __restrict out_16x16
) {
    const uint8_t* ptr = weights_bin + 16;

    const float*   e0_s  = (const float*)ptr; ptr += 16 * 4;
    const float*   e0_b  = (const float*)ptr; ptr += 16 * 4;
    const uint8_t* e0_w  = ptr;               ptr += 16 * 9 * 16; /* INT8 */

    const float*   e1_s  = (const float*)ptr; ptr += 32 * 4;
    const float*   e1_b  = (const float*)ptr; ptr += 32 * 4;
    const uint8_t* e1_w  = ptr;               ptr += 32 * 16 * 8; /* INT4: 16/2 = 8 */

    const float*   e2_s  = (const float*)ptr; ptr += 48 * 4;
    const float*   e2_b  = (const float*)ptr; ptr += 48 * 4;
    const uint8_t* e2_w  = ptr;               ptr += 48 * 16 * 16; /* INT4: 32/2 = 16 */

    const float*   md_s  = (const float*)ptr; ptr += 48 * 4;
    const float*   md_b  = (const float*)ptr; ptr += 48 * 4;
    const uint8_t* md_w  = ptr;               ptr += 48 * 9 * 24; /* INT4: 48/2 = 24 */

    const float*   u1_s  = (const float*)ptr; ptr += 32 * 4;
    const float*   u1_b  = (const float*)ptr; ptr += 32 * 4;
    const uint8_t* u1_w  = ptr;               ptr += 32 * 16 * 24; /* INT4: 48/2 = 24 */

    const float*   c1_s  = (const float*)ptr; ptr += 32 * 4;
    const float*   c1_b  = (const float*)ptr; ptr += 32 * 4;
    const uint8_t* c1_wA = ptr;               ptr += 32 * 9 * 16; /* d1 half (32ch INT4) */
    const uint8_t* c1_wB = ptr;               ptr += 32 * 9 * 16; /* s1 skip half (32ch INT4) */

    const float*   u0_s  = (const float*)ptr; ptr += 16 * 4;
    const float*   u0_b  = (const float*)ptr; ptr += 16 * 4;
    const uint8_t* u0_w  = ptr;               ptr += 16 * 16 * 16; /* INT4: 32/2 = 16 */

    const float*   hd_s  = (const float*)ptr; ptr += 8 * 4;
    const float*   hd_b  = (const float*)ptr; ptr += 8 * 4;
    const int8_t*  hd_wA = (const int8_t*)ptr; ptr += 8 * 9 * 16; /* d0 half (16ch INT8) */
    const int8_t*  hd_wB = (const int8_t*)ptr;                    /* s0 skip half (16ch INT8) */

    /* Scratch layout (32,768 bytes, 16-byte aligned):
     *   0     .. 16383 : tmp_f32 (4096 floats)
     *   16384 .. 20479 : x_in / d0 (4096 u8)
     *   20480 .. 24575 : s0        (4096 u8)
     *   24576 .. 26623 : s1        (2048 u8)
     *   26624 .. 28671 : d1        (2048 u8)
     *   28672 .. 29439 : s2        (768 u8)
     *   29440 .. 30207 : mid       (768 u8)
     */
    float*   tmp = (float*)scratch;
    uint8_t* x0  = scratch + 16384;
    uint8_t* s0  = scratch + 20480;
    uint8_t* s1  = scratch + 24576;
    uint8_t* d1  = scratch + 26624;
    uint8_t* s2  = scratch + 28672;
    uint8_t* mid = scratch + 29440;

    /* Expand idle_16x16 + (action, phase) into 16x16x16 binary {0,1} NHWC */
    for (int i = 0; i < 256; i++) {
        uint8_t* px = x0 + (i << 4);
        for (int c = 0; c < 16; c++) px[c] = 0;
        px[idle_16x16[i] & 7] = 1;
        if (action_id >= 0 && action_id < 3) px[8 + action_id] = 1;
        if (phase_id >= 0 && phase_id < 4) px[11 + phase_id] = 1;
    }

    /* Encoder + Bottleneck */
    float sc_s0 = conv3x3_s1_u8(x0, 1.0f,  s0,  tmp, e0_w, e0_s, e0_b, 16, 16, 16, 16, 1);
    float sc_s1 = conv4x4_s2_u8_i4(s0, sc_s0, s1,  tmp, e1_w, e1_s, e1_b, 16, 16, 16, 32);
    float sc_s2 = conv4x4_s2_u8_i4(s1, sc_s1, s2,  tmp, e2_w, e2_s, e2_b, 8,  8,  32, 48);
    float sc_md = conv3x3_s1_u8(s2, sc_s2, mid, tmp, md_w, md_s, md_b, 4,  4,  48, 48, 0);

    /* Upsample 1: 4x4x48 -> 8x8x32 */
    float sc_d1 = deconv4x4_s2_u8_i4(mid, sc_md, d1, tmp, u1_w, u1_s, u1_b, 4, 4, 48, 32);

    /* Skip-fused c1: Conv3x3([d1(32, sc_d1), s1(32, sc_s1)]) -> 8x8x32 into x0 (reuse buffer!) */
    float mx_c1 = 0.0f;
    for (int y = 0; y < 8; y++) {
        for (int x = 0; x < 8; x++) {
            float* dst = tmp + (y * 8 + x) * 32;
            for (int oc = 0; oc < 32; oc++) {
                const uint8_t* wA = c1_wA + oc * (9 * 16);
                const uint8_t* wB = c1_wB + oc * (9 * 16);
                int32_t accA = 0, accB = 0;
                for (int ky = 0; ky < 3; ky++) {
                    int iy = y + ky - 1;
                    if (iy < 0 || iy >= 8) continue;
                    for (int kx = 0; kx < 3; kx++) {
                        int ix = x + kx - 1;
                        if (ix < 0 || ix >= 8) continue;
                        int off = (iy * 8 + ix) * 32;
                        int k_off = (ky * 3 + kx) * 16;
                        accA += dot_u8_i4(d1 + off, wA + k_off, 32);
                        accB += dot_u8_i4(s1 + off, wB + k_off, 32);
                    }
                }
                float v = relu_f(((float)accA * sc_d1 + (float)accB * sc_s1) * c1_s[oc] + c1_b[oc]);
                dst[oc] = v;
                if (v > mx_c1) mx_c1 = v;
            }
        }
    }
    float sc_c1 = quantize_f32_to_u8(tmp, d1, 8 * 8 * 32, mx_c1);

    /* Upsample 0: 8x8x32 -> 16x16x16 into x0 */
    float sc_d0 = deconv4x4_s2_u8_i4(d1, sc_c1, x0, tmp, u0_w, u0_s, u0_b, 8, 8, 32, 16);

    /* Final Skip-fused Head: Conv3x3([d0(16, sc_d0), s0(16, sc_s0)]) -> 16x16x8 INT8 + argmax! */
    for (int y = 0; y < 16; y++) {
        for (int x = 0; x < 16; x++) {
            uint8_t best_id = 0;
            float best_val = -1e30f;
            for (int oc = 0; oc < 8; oc++) {
                const int8_t* wA = hd_wA + oc * (9 * 16);
                const int8_t* wB = hd_wB + oc * (9 * 16);
                int32_t accA = 0, accB = 0;
                for (int ky = 0; ky < 3; ky++) {
                    int iy = y + ky - 1;
                    if (iy < 0 || iy >= 16) continue;
                    for (int kx = 0; kx < 3; kx++) {
                        int ix = x + kx - 1;
                        if (ix < 0 || ix >= 16) continue;
                        int off = (iy * 16 + ix) * 16;
                        int k_off = (ky * 3 + kx) * 16;
                        accA += dot_u8_i8(x0 + off, wA + k_off, 16);
                        accB += dot_u8_i8(s0 + off, wB + k_off, 16);
                    }
                }
                float val = ((float)accA * sc_d0 + (float)accB * sc_s0) * hd_s[oc] + hd_b[oc];
                if (val > best_val) { best_val = val; best_id = (uint8_t)oc; }
            }
            out_16x16[y * 16 + x] = best_id;
        }
    }
}
