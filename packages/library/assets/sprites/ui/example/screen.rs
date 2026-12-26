use ashfox_bevy_foundation::{
    SpriteAtlas,
    assets::game::sprite::{
        SpriteAction, SpriteControl, SpriteDraw, SpriteEdge, SpriteGauge, SpriteInput,
        SpritePlayer, SpriteView,
    },
};
use bevy::prelude::*;
use serde_json::Value;
use std::collections::HashMap;

const GEAR: [&str; 3] = ["sword", "shield", "pack"];
const ITEMS: [&str; 3] = ["potion", "key", "coin"];
fn icon(item: &str) -> String {
    format!("{}_24", if item == "pack" { "bag" } else { item })
}
const SUPPLIES: [&str; 6] = ["sword", "shield", "pack", "potion", "key", "coin"];
const ACTIONS: [&str; 16] = [
    "talk", "bag", "cast", "back", "gear", "items", "sword", "shield", "pack", "potion", "key",
    "coin", "strength", "scroll", "auto", "equip",
];
#[derive(Default)]
pub struct Game {
    pub page: String,
    pub focus: String,
    pub hover: String,
    pub held: String,
    pub selected: String,
    pub equipped: String,
    pub auto: bool,
    pub strength: f64,
    pub scroll: f64,
    pub hp: f64,
    pub cast: f64,
    pub reduced: bool,
    disabled: String,
    size: String,
}
#[derive(Default)]
struct Placement {
    pos: (i32, i32),
    size: Option<UVec2>,
    clip: Option<IRect>,
    value: f64,
}
fn at(x: i32, y: i32) -> Placement {
    Placement {
        pos: (x, y),
        ..default()
    }
}

struct Node {
    changed: bool,
    key: String,
    id: String,
    view: SpriteView,
    control: Option<SpriteControl>,
    gauge: Option<SpriteGauge>,
    layers: Vec<String>,
    input: SpriteInput,
    entities: Vec<Entity>,
}
impl Node {
    fn frame(&self) -> &str {
        self.control
            .as_ref()
            .and_then(|c| c.layers().next())
            .map_or(&self.id, |(_, f)| f)
    }
}
struct Effect {
    player: SpritePlayer,
    frame: String,
}
#[derive(Resource)]
pub struct Quay {
    pub elapsed: f64,
    pub atlas: Handle<SpriteAtlas>,
    pub game: Game,
    pub events: Vec<String>,
    nodes: Vec<Node>,
    layout: Value,
    first: HashMap<String, String>,
    effects: HashMap<u8, Effect>,
    ready: bool,
    material: Handle<ColorMaterial>,
    scale: u32,
    origin: IVec2,
    used: usize,
}
impl Quay {
    pub fn new(atlas: Handle<SpriteAtlas>) -> Self {
        Self {
            elapsed: 0.,
            atlas,
            game: Game {
                page: "field".into(),
                focus: "talk".into(),
                selected: "sword".into(),
                hp: 1.,
                strength: 0.5,
                size: "normal".into(),
                ..default()
            },
            nodes: vec![],
            layout: serde_json::from_str(include_str!("layout.json")).unwrap(),
            first: default(),
            effects: default(),
            ready: false,
            events: vec![],
            material: default(),
            scale: 1,
            origin: IVec2::ZERO,
            used: 0,
        }
    }
    fn play(&mut self, a: &SpriteAtlas, index: u8, name: &str) {
        if self.game.reduced {
            return;
        }
        let mut player = SpritePlayer::default();
        let frame = player.play(a, name).unwrap().frame.to_owned();
        self.effects.insert(index, Effect { player, frame });
    }
    fn activate(&mut self, a: &SpriteAtlas, key: &str) {
        let g = &mut self.game;
        match key {
            "talk" | "bag" | "back" => {
                let (page, focus) = match key {
                    "talk" => ("dialogue", "bag"),
                    "bag" => ("inventory", g.selected.as_str()),
                    _ => ("field", "talk"),
                };
                g.page = page.into();
                g.focus = focus.into();
                g.hover.clear();
                self.effects.remove(&0);
                if page != "field" {
                    self.play(a, 0, &format!("{page}#open"))
                }
            }
            "gear" | "items" => {
                let group = if key == "gear" { GEAR } else { ITEMS };
                if !group.contains(&g.selected.as_str()) {
                    g.selected = group[0].into();
                }
                g.focus = key.into();
            }
            "equip" => g.equipped = g.selected.clone(),
            "auto" => g.auto = !g.auto,
            "cast" if g.cast == 0. => g.cast = 2.,
            k if SUPPLIES.contains(&k) => g.selected = k.into(),
            _ => {}
        }
    }
    pub fn command(&mut self, a: &SpriteAtlas, kind: &str, key: &str, value: f64) {
        let g = &mut self.game;
        let edge = match kind {
            "focus" => {
                g.focus = key.into();
                g.hover.clear();
                return;
            }
            "hover" => {
                g.hover = key.into();
                return;
            }
            "leave" => {
                g.hover.clear();
                return;
            }
            "value" => {
                let x = value.clamp(0., 1.);
                if key == "scroll" {
                    g.scroll = x
                } else {
                    g.strength = x
                }
                return;
            }
            "resize" => {
                g.size = key.into();
                return;
            }
            "motion" => {
                g.reduced = key == "off";
                if g.reduced {
                    self.effects.clear();
                }
                return;
            }
            "damage" => {
                self.game.hp = value;
                let amount = 10 + (40. * self.game.strength).round() as u32;
                self.play(a, 3, &format!("digit_{}#critical", amount / 10));
                self.play(a, 4, &format!("digit_{}#critical", amount % 10));
                self.play(a, 5, "hit#impact");
                return;
            }
            "press" => Some(SpriteEdge::Press),
            "release" => Some(SpriteEdge::Release),
            "cancel" => Some(SpriteEdge::Cancel),
            "activate" => Some(SpriteEdge::Activate),
            "disable" => {
                g.disabled = key.into();
                None
            }
            "enable" => {
                g.disabled.clear();
                return;
            }
            _ => return,
        };
        if key == "back" && kind == "activate" && self.effects.remove(&0).is_some() {
            self.events.push("activate back".into());
            return self.activate(a, "back");
        }
        let Some(n) = self.nodes.iter_mut().find(|n| n.key == key) else {
            return;
        };
        let Some(c) = &mut n.control else { return };
        let input = SpriteInput {
            enabled: kind != "disable" && n.input.enabled,
            inside: Some(kind == "press" || key == g.hover || value == 1.),
            focused: kind == "activate" || key == g.focus,
            ..n.input
        };
        let (action, dirty) = c
            .update(a, input, edge, 0., |m| self.events.push(m.name.clone()))
            .unwrap();
        n.changed |= dirty;
        g.held = if c.captured() {
            key.into()
        } else {
            String::new()
        };
        if let Some(action) = action {
            self.events.push(format!("{action:?} {key}").to_lowercase());
            if action == SpriteAction::Activate {
                self.activate(a, key)
            }
        }
    }
    pub fn navigate(&mut self, a: &SpriteAtlas, key: &str) {
        let focus = self.game.focus.clone();
        if key == "accept" {
            return self.command(a, "activate", &focus, 0.);
        }
        if key == "back" {
            return self.command(a, "activate", "back", 0.);
        }
        if (key == "left" || key == "right") && matches!(focus.as_str(), "strength" | "scroll") {
            let (id, x) = if focus == "scroll" {
                ("scroll", self.game.scroll)
            } else {
                ("strength", self.game.strength)
            };
            return self.command(
                a,
                "value",
                id,
                x + if key == "left" { -0.125 } else { 0.125 },
            );
        }
        let mut keys: Vec<_> = self
            .nodes
            .iter()
            .filter(|n| ACTIONS.contains(&n.key.as_str()))
            .map(|n| n.key.clone())
            .collect();
        keys.dedup();
        if !keys.is_empty() {
            let i = keys.iter().position(|s| s == &focus).unwrap_or(0);
            self.command(
                a,
                "focus",
                &keys[(i + if key == "up" || key == "left" {
                    keys.len() - 1
                } else {
                    1
                }) % keys.len()],
                0.,
            )
        }
    }
    pub fn pointer(&mut self, a: &SpriteAtlas, kind: &str, pos: IVec2, touch: bool) {
        let key = self
            .nodes
            .iter()
            .find(|n| {
                ACTIONS.contains(&n.key.as_str()) && n.view.contains(a, n.frame(), pos).unwrap()
            })
            .map(|n| n.key.clone())
            .unwrap_or_default();
        let target = if self.game.held.is_empty() {
            key.clone()
        } else {
            self.game.held.clone()
        };
        self.game.hover = if touch { String::new() } else { key.clone() };
        if target.is_empty() {
            return;
        }
        if (kind == "press" || kind == "move" && !self.game.held.is_empty())
            && let Some(n) = self.nodes.iter().find(|n| n.key == target)
        {
            let p = (pos - n.view.origin).as_dvec2() / self.scale as f64;
            if target == "strength" {
                self.command(a, "value", "strength", (p.x - 8.) / 128.)
            }
            if target == "scroll" {
                self.command(a, "value", "scroll", (p.y - 16.) / 96.)
            }
        }
        if kind != "move" {
            self.command(a, kind, &target, if key == target { 1. } else { 0. })
        }
    }
    fn view(&self, x: i32, y: i32, size: UVec2, clip: Option<IRect>) -> SpriteView {
        let s = self.scale as i32;
        SpriteView {
            origin: self.origin + IVec2::new(x, y) * s,
            size,
            scale: self.scale,
            clip: clip.map(|r| IRect {
                min: self.origin + r.min * s,
                max: self.origin + r.max * s,
            }),
            layer: (self.used * 6) as i16,
        }
    }
    fn put(
        &mut self,
        w: &mut World,
        a: &SpriteAtlas,
        key: &str,
        id: &str,
        placement: Placement,
        dt: f64,
    ) -> String {
        let Placement {
            pos: (x, y),
            size,
            clip,
            value,
        } = placement;
        let g = &self.game;
        let is_gauge = matches!(id, "health" | "mana" | "cast" | "cooldown");
        let frame = self.first.get(id).map_or(id, String::as_str);
        let f = &a.sprites[frame];
        let view = self.view(x, y, size.unwrap_or(UVec2::new(f.width, f.height)), clip);
        let input = SpriteInput {
            enabled: key.is_empty() || key != "locked" && key != g.disabled,
            focused: !key.is_empty() && key == g.focus,
            hover: !key.is_empty() && key == g.hover,
            selected: key == g.selected
                || key
                    == if ITEMS.contains(&g.selected.as_str()) {
                        "items"
                    } else {
                        "gear"
                    },
            checked: !key.is_empty() && (key == g.equipped || key == "auto" && g.auto),
            value: match key {
                "scroll" => g.scroll,
                "strength" => g.strength,
                "ring" => (g.cast / 1.5).min(1.),
                _ => value,
            },
            reduced_motion: g.reduced,
            ..default()
        };
        let i = self.used;
        self.used += 1;
        let fresh = self.nodes.get(i).is_none_or(|n| n.id != id);
        if fresh {
            let node = Node {
                changed: false,
                key: key.into(),
                id: id.into(),
                view,
                gauge: is_gauge.then(|| a.gauge(id).unwrap()),
                layers: vec![],
                control: if !is_gauge && self.first.contains_key(id) {
                    a.control(id).ok()
                } else {
                    None
                },
                input,
                entities: vec![],
            };
            if i == self.nodes.len() {
                self.nodes.push(node)
            } else {
                for e in std::mem::replace(&mut self.nodes[i], node).entities {
                    w.despawn(e);
                }
            }
        }
        let n = &mut self.nodes[i];
        let mut dirty =
            std::mem::take(&mut n.changed) || fresh || n.view != view || n.input != input;
        n.view = view;
        n.input = input;
        key.clone_into(&mut n.key);
        if let Some(c) = &mut n.control {
            let ready = key == "ring" && self.ready;
            dirty |= c
                .update(
                    a,
                    input,
                    ready.then_some(SpriteEdge::Activate),
                    if fresh { 0. } else { dt },
                    |m| self.events.push(m.name.clone()),
                )
                .unwrap()
                .1;
        }
        if let Some(gauge) = &mut n.gauge {
            let columns = (gauge.live(), gauge.trail());
            gauge
                .update(a, value, 1., id == "health" && value <= 0.25, g.reduced, dt)
                .unwrap();
            dirty |= columns != (gauge.live(), gauge.trail());
            if !gauge.layers().map(|(_, frame)| frame).eq(n.layers.iter()) {
                n.layers = gauge.layers().map(|(_, frame)| frame.to_owned()).collect();
                dirty = true;
            }
        }
        if dirty {
            for e in n.entities.drain(..) {
                w.despawn(e);
            }
            let mut spawn = |pose| {
                let entity = match pose {
                    SpriteDraw::Sprite(s, t) => w.spawn((s, t)).id(),
                    SpriteDraw::Mesh(m, t) => {
                        let mesh = w.resource_mut::<Assets<Mesh>>().add(m);
                        w.spawn((Mesh2d(mesh), MeshMaterial2d(self.material.clone()), t))
                            .id()
                    }
                };
                n.entities.push(entity);
            };
            if let Some(gauge) = &n.gauge {
                for pose in view.draw_gauge(a, gauge).unwrap() {
                    spawn(pose);
                }
            } else if let Some(c) = &n.control {
                for (z, (_, frame)) in c.layers().enumerate() {
                    let v = SpriteView {
                        layer: view.layer + z as i16,
                        ..view
                    };
                    if let Some(pose) = v.draw(a, frame).unwrap() {
                        spawn(pose);
                    }
                }
            } else if let Some(pose) = view.draw(a, id).unwrap() {
                spawn(pose)
            }
        }
        n.frame().into()
    }
}
impl Quay {
    pub fn tick(&mut self, w: &mut World, a: &SpriteAtlas, dt: f64, viewport: UVec2) {
        if self.first.is_empty() {
            for (id, f) in &a.sprites {
                self.first
                    .entry(f.sprite.clone())
                    .or_insert_with(|| id.clone());
            }
            self.material = w
                .resource_mut::<Assets<ColorMaterial>>()
                .add(ColorMaterial::from(a.texture.clone().unwrap()));
        }
        self.used = 0;
        self.scale = (viewport.x / 640).min(viewport.y / 360).max(1);
        self.origin = -IVec2::new(320, 180) * self.scale as i32;
        self.effects.retain(|_, effect| {
            let pose = effect.player.advance(a, dt, 1.).unwrap();
            effect.frame = pose.frame.into();
            for m in pose.events {
                self.events.push(m.name.clone());
            }
            !pose.stopped
        });
        let previous = self.game.cast;
        self.game.cast = (previous - dt).max(0.);
        if previous > 1.5 && self.game.cast <= 1.5 {
            self.command(a, "damage", "health", (self.game.hp - 0.3).max(0.1))
        }
        self.ready = previous > 0. && self.game.cast == 0. && !self.game.auto;
        if previous > 0. && self.game.cast == 0. && self.game.auto {
            self.activate(a, "cast")
        }
        let layout = std::mem::take(&mut self.layout);
        let page = if self.game.page == "inventory" && self.game.size != "normal" {
            &self.game.size
        } else {
            &self.game.page
        };
        let selected = self.game.selected.clone();
        for row in layout[page].as_array().unwrap() {
            let key = row[0].as_str().unwrap();
            let key = if key == "current" {
                selected.as_str()
            } else if ITEMS.contains(&selected.as_str())
                && let Some(i) = GEAR.iter().position(|k| *k == key)
            {
                ITEMS[i]
            } else {
                key
            };
            let id = row[1].as_str().unwrap();
            let x = row[2].as_i64().unwrap() as i32;
            let y = row[3].as_i64().unwrap() as i32;
            let size = row[4]
                .as_u64()
                .map(|v| UVec2::new(v as u32, row[5].as_u64().unwrap() as u32));
            if id == "health" || id == "mana" {
                let value = if id == "health" { self.game.hp } else { 0.75 };
                self.put(w, a, key, id, Placement { value, ..at(x, y) }, dt);
                continue;
            }
            if key == "panel"
                && let Some(effect) = self.effects.get(&0)
                && !effect.frame.ends_with("#ready")
            {
                self.put(
                    w,
                    a,
                    "",
                    &effect.frame.clone(),
                    Placement { size, ..at(x, y) },
                    dt,
                );
                break;
            }
            let owner = if key == "pick" {
                format!("label_{}", self.game.selected)
            } else {
                id.into()
            };
            let pose = self.put(w, a, key, &owner, Placement { size, ..at(x, y) }, dt);
            let f = &a.sprites[&pose];
            let l = f
                .layout(size.unwrap_or(UVec2::new(f.width, f.height)), 1)
                .unwrap();
            let socket = |name| l.socket(name).unwrap().floor().as_ivec2() + IVec2::new(x, y);
            if let Some(label) = row[6].as_str() {
                let name = format!(
                    "label_{}",
                    if key == "equip" && self.game.equipped == self.game.selected {
                        "done"
                    } else {
                        label
                    }
                );
                let p = socket("art:content");
                self.put(
                    w,
                    a,
                    "",
                    &name,
                    at(
                        p.x - a.sprites[&name].trim.as_ref().unwrap().w as i32 / 2,
                        p.y - 6,
                    ),
                    dt,
                );
            }
            if SUPPLIES.contains(&key) {
                let p = socket("surface:item");
                self.put(w, a, "", &icon(key), at(p.x - 12, p.y - 12), dt);
            }
            if key == "strength" || key == "scroll" {
                let (name, pos, dx, dy) = if key == "scroll" {
                    ("scroll_thumb", "art.thumb:content", 7, 18)
                } else {
                    ("slider_handle", "art.handle:content", 10, 10)
                };
                let p = socket(pos);
                self.put(w, a, key, name, at(p.x - dx, p.y - dy), dt);
            }
        }
        self.layout = layout;
        if self.game.page == "inventory"
            && self.game.size == "normal"
            && self
                .effects
                .get(&0)
                .is_none_or(|e| e.frame.ends_with("#ready"))
        {
            let clip = Some(IRect::new(364, 100, 480, 228));
            for (j, item) in SUPPLIES.iter().enumerate() {
                let y = 100 + j as i32 * 32 - (self.game.scroll * 64.).round() as i32;
                self.put(w, a, "", &icon(item), Placement { clip, ..at(364, y) }, dt);
                self.put(
                    w,
                    a,
                    "",
                    &format!("label_{item}"),
                    Placement {
                        clip,
                        ..at(396, y + 8)
                    },
                    dt,
                );
            }
        }
        if self.game.page == "field" {
            if !self.game.equipped.is_empty() {
                self.put(w, a, "", "hotbar_slot", at(456, 312), dt);
                self.put(w, a, "", &icon(&self.game.equipped), at(460, 316), dt);
            }
            if self.game.cast > 0. {
                let t = self.game.cast;
                let (id, value) = if t > 1.5 {
                    ("cast", (2. - t) * 2.)
                } else {
                    ("cooldown", t / 1.5)
                };
                self.put(
                    w,
                    a,
                    "",
                    id,
                    Placement {
                        value,
                        ..at(256, 308)
                    },
                    dt,
                );
            }
            for (index, x, y) in [(3, 312, 134), (4, 322, 134), (5, 304, 164)] {
                if let Some(effect) = self.effects.get(&index) {
                    self.put(w, a, "", &effect.frame.clone(), at(x, y), dt);
                }
            }
        }
        for n in self.nodes.drain(self.used..) {
            for e in n.entities {
                w.despawn(e);
            }
        }
    }
    pub fn clear(&mut self, w: &mut World) {
        for n in self.nodes.drain(..) {
            for e in n.entities {
                w.despawn(e);
            }
        }
    }
}
