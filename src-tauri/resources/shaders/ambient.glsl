//!PARAM intensity
//!TYPE float
//!MINIMUM 0.0
//!MAXIMUM 1.0
//!DEFAULT 0.35

//!PARAM spread
//!TYPE float
//!MINIMUM 0.1
//!MAXIMUM 3.0
//!DEFAULT 1.0

//!PARAM video_aspect
//!TYPE float
//!MINIMUM 0.1
//!MAXIMUM 10.0
//!DEFAULT 1.777778

//!PARAM zoom
//!TYPE float
//!MINIMUM 0.5
//!MAXIMUM 3.0
//!DEFAULT 1.0

//!HOOK OUTPUT
//!BIND HOOKED
//!SAVE VEGA_AMB_GRID
//!WIDTH 16
//!HEIGHT 12
//!COMPONENTS 4
//!DESC Vega Ambient Lighting - downsample frame

vec4 hook() {
    return HOOKED_tex(HOOKED_pos);
}

//!HOOK OUTPUT
//!BIND VEGA_AMB_GRID
//!SAVE VEGA_AMB_QUAD
//!WIDTH 2
//!HEIGHT 2
//!COMPONENTS 4
//!DESC Vega Ambient Lighting - quadrant averages

vec4 hook() {
    vec2 center = VEGA_AMB_GRID_pos;
    vec2 pt = VEGA_AMB_GRID_pt;
    vec4 sum = vec4(0.0);
    for (int iy = -1; iy <= 1; iy++) {
        float fy = float(iy) * 2.0;
        for (int ix = 0; ix < 4; ix++) {
            float fx = (float(ix) * 2.0) - 3.0;
            sum += VEGA_AMB_GRID_tex(clamp(center + vec2(fx, fy) * pt, 0.0, 1.0));
        }
    }
    return sum / 12.0;
}

//!HOOK OUTPUT
//!BIND HOOKED
//!BIND VEGA_AMB_QUAD
//!SAVE HOOKED
//!DESC Vega Ambient Lighting - composite letterbox glow

vec4 hook() {
    vec2 out_size = max(HOOKED_size, vec2(1.0));
    float out_aspect = out_size.x / out_size.y;
    float rel = max(video_aspect, 0.1) / max(out_aspect, 0.1);
    float z = max(zoom, 0.5);

    vec2 norm_video = vec2(min(1.0, rel), min(1.0, 1.0 / rel)) * z;
    vec2 rect_min = 0.5 - 0.5 * norm_video;
    vec2 rect_max = 0.5 + 0.5 * norm_video;

    float bar_top = max(rect_min.y, 0.0);
    float bar_bottom = max(1.0 - rect_max.y, 0.0);
    float bar_left = max(rect_min.x, 0.0);
    float bar_right = max(1.0 - rect_max.x, 0.0);

    vec2 pos = HOOKED_pos;
    if (
        pos.x >= bar_left &&
        pos.x <= 1.0 - bar_right &&
        pos.y >= bar_top &&
        pos.y <= 1.0 - bar_bottom
    ) {
        vec2 vuv = clamp((pos - rect_min) / max(norm_video, vec2(1e-5)), 0.0, 1.0);
        return HOOKED_tex(vuv);
    }

    vec3 tl = VEGA_AMB_QUAD_tex(vec2(0.25, 0.25)).rgb;
    vec3 tr = VEGA_AMB_QUAD_tex(vec2(0.75, 0.25)).rgb;
    vec3 bl = VEGA_AMB_QUAD_tex(vec2(0.25, 0.75)).rgb;
    vec3 br = VEGA_AMB_QUAD_tex(vec2(0.75, 0.75)).rgb;

    float v_fade = max(
        bar_top > 1e-5 ? (bar_top - pos.y) / bar_top : 0.0,
        bar_bottom > 1e-5 ? (pos.y - (1.0 - bar_bottom)) / bar_bottom : 0.0
    );
    float h_fade = max(
        bar_left > 1e-5 ? (bar_left - pos.x) / bar_left : 0.0,
        bar_right > 1e-5 ? (pos.x - (1.0 - bar_right)) / bar_right : 0.0
    );
    float fade = clamp(1.0 - max(max(v_fade, h_fade), 0.0) / max(spread, 0.1), 0.0, 1.0);

    vec2 uv = clamp(pos, 0.0, 1.0);
    vec3 color = mix(mix(tl, tr, uv.x), mix(bl, br, uv.x), uv.y) * clamp(intensity, 0.0, 1.0) * fade;

    float noise = fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715)))) - 0.5;
    color = clamp(color + noise / 255.0, 0.0, 1.0);
    return vec4(color, 1.0);
}
