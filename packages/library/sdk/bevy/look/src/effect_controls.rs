// Generated from spec/materialEffects.ts by scripts/docs/language.js.
material_controls! {
    Dissolve {
        threshold: (0., 1., false, "ratio"),
        edge_width: (0., 1., false, "ratio"),
        red: (0., 1., false, "linear"),
        green: (0., 1., false, "linear"),
        blue: (0., 1., false, "linear"),
        mask: (0., 2., true, "0 noise, 1 alpha, 2 linear luminance"),
    }
    HitFlash {
        red: (0., 1., false, "linear"),
        green: (0., 1., false, "linear"),
        blue: (0., 1., false, "linear"),
        mix: (0., 1., false, "ratio"),
    }
    Outline {
        width: (0., 16., false, "screen px"),
        red: (0., 1., false, "linear"),
        green: (0., 1., false, "linear"),
        blue: (0., 1., false, "linear"),
    }
    Fresnel {
        exponent: (0., 64., false, "power (0 off)"),
        red: (0., 1., false, "linear"),
        green: (0., 1., false, "linear"),
        blue: (0., 1., false, "linear"),
    }
    UvScroll {
        u: (-64., 64., false, "tiles/s"),
        v: (-64., 64., false, "tiles/s"),
    }
    EmissivePulse {
        intensity: (0., 64., false, "linear gain"),
        frequency: (0., 64., false, "Hz"),
        phase: (0., 1., false, "cycles"),
    }
}
