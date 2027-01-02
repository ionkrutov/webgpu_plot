// The marker shapes as signed distances, shared by the 2-D and 3-D marker shaders (ids: SHAPE_IDS).

/**
 * markerSdf(sid, p, r, ew): p is the offset from the marker centre in px with y down, r the outer
 * radius and ew the edge width. Negative inside. markerIsStroke(sid) marks shapes made of strokes
 * only, which are painted in the edge colour and are ew wide.
 */
export const markerSdfCode = `
fn sdfBox(p: vec2f, b: vec2f) -> f32 {
    let d = abs(p) - b;
    return length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0);
}

// Equilateral triangle with its apex at +y and circumradius r.
fn sdfTriangle(p: vec2f, r: f32) -> f32 {
    return max(abs(p.x) * 0.866025 + p.y * 0.5, -p.y) - r * 0.5;
}

fn sdfPlus(p: vec2f, r: f32, hw: f32) -> f32 {
    return min(sdfBox(p, vec2f(hw, r)), sdfBox(p, vec2f(r, hw)));
}

fn sdfX(p: vec2f, r: f32, hw: f32) -> f32 {
    return sdfPlus(vec2f(p.x - p.y, p.x + p.y) * 0.70710678, r, hw);
}

// Regular star with n tips, one pointing up: tips at radius r, inner corners at r * inner.
fn sdfStar(p: vec2f, n: f32, r: f32, inner: f32) -> f32 {
    let sector = 6.2831853 / n;
    var a = atan2(p.x, -p.y);
    a = abs(a - sector * floor(a / sector + 0.5));   // angle from the nearest tip
    let q = length(p) * vec2f(cos(a), sin(a));
    let tip = vec2f(r, 0.0);
    let edge = r * inner * vec2f(cos(sector * 0.5), sin(sector * 0.5)) - tip;
    let v = q - tip;
    let t = clamp(dot(v, edge) / dot(edge, edge), 0.0, 1.0);
    return length(v - edge * t) * select(1.0, -1.0, edge.x * v.y - edge.y * v.x > 0.0);
}

fn markerIsStroke(sid: u32) -> bool { return sid >= 1u && sid <= 6u; }

fn markerSdf(sid: u32, p: vec2f, r: f32, ew: f32) -> f32 {
    let hw = ew * 0.5;
    switch (sid) {
        case 1u:  { return sdfPlus(p, r, hw); }
        case 2u:  { return min(sdfPlus(p, r, hw), sdfX(p, r, hw)); }
        case 3u:  { return length(p) - r * 0.35; }
        case 4u:  { return sdfX(p, r, hw); }
        case 5u:  { return sdfBox(p, vec2f(r, hw)); }
        case 6u:  { return sdfBox(p, vec2f(hw, r)); }
        case 7u:  { return sdfBox(p, vec2f(r, r)); }
        case 8u:  { return (abs(p.x) + abs(p.y) - r) * 0.70710678; }
        case 9u:  { return sdfTriangle(vec2f(p.x, -p.y), r); }
        case 10u: { return sdfTriangle(p, r); }
        case 11u: { return sdfTriangle(vec2f(-p.y, p.x), r); }
        case 12u: { return sdfTriangle(vec2f(p.y, -p.x), r); }
        case 13u: { return sdfStar(p, 5.0, r, 0.382); }
        case 14u: { return sdfStar(p, 6.0, r, 0.57735); }
        default:  { return length(p) - r; }
    }
}
`;
