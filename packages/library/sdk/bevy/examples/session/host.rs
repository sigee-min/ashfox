//! Local CLI transport. Keep the compiler alive across publications.
use super::*;
use ashfox_bevy::foundation::regional::{
    RegionalArchetype, RegionalCompletion, RegionalTileRecord,
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdout, Stdio};

struct Host {
    child: Child,
    output: BufReader<ChildStdout>,
}
impl Drop for Host {
    fn drop(&mut self) {
        self.child.stdin.take();
        let _ = self.child.wait();
    }
}
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
#[derive(Deserialize)]
struct Part {
    offset: usize,
    length: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Placement {
    ticket: RegionalRevision,
    command_id: String,
    source: usize,
    slot: usize,
    placement: String,
    design: RegionalArchetype,
    files: Vec<Part>,
}
#[derive(Deserialize)]
struct Completion {
    ticket: RegionalRevision,
    key: String,
    bytes: Part,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Product {
    ticket: RegionalRevision,
    command_id: String,
    columns: Vec<[i32; 2]>,
    records: Vec<RegionalTileRecord>,
    placements: Vec<Placement>,
    completed: Vec<Completion>,
}
#[derive(Deserialize)]
struct Header {
    ok: bool,
    bytes: usize,
    error: Option<String>,
    product: Option<Product>,
}
impl Product {
    fn unpack(self, bytes: &[u8]) -> Result<BlockProduct> {
        let mut cursor = 0;
        let mut read = |p: Part| -> Result<Vec<u8>> {
            if p.offset != cursor || p.length > bytes.len() - cursor {
                return Err("Invalid host range".into());
            }
            cursor += p.length;
            Ok(bytes[p.offset..cursor].to_vec())
        };
        let mut placements = Vec::new();
        for p in self.placements {
            placements.push(BlockPlacement {
                ticket: p.ticket,
                command_id: p.command_id,
                source: p.source,
                slot: p.slot,
                placement: p.placement,
                design: p.design,
                files: p.files.into_iter().map(&mut read).collect::<Result<_>>()?,
            });
        }
        let mut completed = Vec::new();
        for c in self.completed {
            completed.push(RegionalCompletion {
                ticket: c.ticket,
                key: c.key,
                bytes: read(c.bytes)?,
            });
        }
        if cursor != bytes.len() {
            return Err("Trailing host bytes".into());
        }
        Ok(BlockProduct {
            ticket: self.ticket,
            command_id: self.command_id,
            columns: self.columns,
            records: self.records,
            completed,
            placements,
        })
    }
}
fn revision(r: &RegionalRevision) -> Value {
    json!({"world":r.world,"baseDigest":r.base_digest,"generation":r.generation,"revision":r.revision})
}
fn command(c: &BlockCommand) -> Value {
    let changes: Vec<_> = c
        .changes
        .iter()
        .map(|e| {
            let action = match e.action {
                BlockAction::Break => "break",
                BlockAction::Place => "place",
            };
            json!({"cell":e.cell,"material":e.material,"action":action})
        })
        .collect();
    json!({"expected":revision(&c.expected),"commandId":c.command_id,"changes":changes})
}
impl Host {
    fn open(r: &RegionalRevision) -> Result<Self> {
        let mut child = std::process::Command::new("ashfox")
            .args(["world", "host"])
            .arg(env::var("ASHFOX_WORLD_SOURCE")?)
            .arg("--epoch")
            .arg(r.generation.to_string())
            .arg("--generation")
            .arg(&r.base_digest)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let output = BufReader::new(child.stdout.take().unwrap());
        let mut host = Self { child, output };
        host.read()?;
        Ok(host)
    }
    fn read(&mut self) -> Result<Option<BlockProduct>> {
        let mut line = String::new();
        self.output.by_ref().take(16 << 20).read_line(&mut line)?;
        if !line.ends_with('\n') {
            return Err("Missing or oversized host response".into());
        }
        let h: Header = serde_json::from_str(&line)?;
        if !h.ok {
            return Err(h.error.unwrap_or_default().into());
        }
        if h.bytes > 64 << 20 {
            return Err("Oversized block product".into());
        }
        let mut bytes = vec![0; h.bytes];
        self.output.read_exact(&mut bytes)?;
        h.product.map(|p| p.unpack(&bytes)).transpose()
    }
    fn send(&mut self, v: Value) -> Result<Option<BlockProduct>> {
        writeln!(self.child.stdin.as_mut().unwrap(), "{v}")?;
        self.read()
    }
    fn prepare(&mut self, c: &BlockCommand) -> Result<BlockProduct> {
        self.send(json!({"op":"prepare","command":command(c)}))?
            .ok_or("Missing block product".into())
    }
    fn finish(&mut self, c: &BlockCommand, r: Option<&RegionalRevision>) -> Result<()> {
        self.send(match r {
            Some(r) => {
                json!({"op":"confirm","receipt":{"command":command(c),"revision":revision(r)}})
            }
            None => json!({"op":"discard","command":command(c),"reason":"rejected"}),
        })?;
        Ok(())
    }
}

type Prepared = (
    Host,
    BlockCommand,
    BlockTransaction,
    BlockProduct,
    Vec<NavigationChange>,
);
#[derive(Default)]
pub(super) struct Wall {
    host: Option<Host>,
    task: Option<std::thread::JoinHandle<Result<Prepared>>>,
    publishing: Option<(BlockCommand, std::sync::Mutex<BlockReceipt>)>,
    pub(super) receipt: Option<(BlockCommand, RegionalRevision)>,
    pub(super) blocks: Option<DeltaBlocks>,
    serial: u64,
}
impl Wall {
    pub(super) fn update(
        &mut self,
        w: &mut World,
        c: &Config,
        r: &RegionalRevision,
        pos: V,
        edit: bool,
    ) -> bool {
        if let Some(task) = &self.task {
            if !task.is_finished() {
                return true;
            }
            let prepared = self.task.take().unwrap().join().unwrap();
            match prepared {
                Ok((host, command, tx, product, bounds)) => {
                    self.host = Some(host);
                    match tx.stage(
                        &mut w.resource_mut::<AshfoxRegionalState>(),
                        product,
                        move |_| (true, bounds),
                    ) {
                        Ok(receipt) => {
                            self.publishing = Some((command, std::sync::Mutex::new(receipt)))
                        }
                        Err(e) => self.reject(&command, e),
                    }
                }
                Err(e) => warn!("Wall preparation failed: {e}"),
            }
        }
        if let Some((command, receipt)) = &mut self.publishing {
            let Some(result) = receipt.get_mut().unwrap().poll() else {
                return true;
            };
            let command = command.clone();
            self.publishing = None;
            match result {
                Ok((cmd, next)) => {
                    self.host
                        .as_mut()
                        .unwrap()
                        .finish(&cmd, Some(&next))
                        .expect("Check host publication before retry");
                    self.blocks
                        .as_mut()
                        .unwrap()
                        .committed(&cmd, next.clone())
                        .unwrap();
                    info!("Wall revision {} {:?}", next.revision, cmd.changes);
                    self.receipt = Some((cmd, next));
                }
                Err(e) => self.reject(&command, e),
            }
        }
        if !edit {
            return false;
        }
        if self.blocks.is_none() {
            let mut state = w.resource_mut::<AshfoxRegionalState>();
            let Some(index) = state.index() else {
                warn!("Wait for the regional index");
                return false;
            };
            let tiles = index.tiles.len();
            if let Err(error) = state.enable_edits(tiles, 64 << 20) {
                warn!("Cannot enable edits: {error}");
                return false;
            }
            self.blocks = Some(DeltaBlocks::new(r.clone(), None).unwrap());
        }
        let open = !self.blocks.as_ref().unwrap().cells().is_empty();
        self.serial += 1;
        let cmd = BlockCommand {
            expected: r.clone(),
            command_id: format!("wall-{}", self.serial),
            changes: c
                .wall
                .iter()
                .map(|&cell| BlockEdit {
                    cell,
                    material: c.material.clone(),
                    action: if open {
                        BlockAction::Place
                    } else {
                        BlockAction::Break
                    },
                })
                .collect(),
        };
        let bounds = [pos, V::from(c.target)]
            .map(|p| NavigationChange {
                min: p - V::new(0.24, 0., 0.24),
                max: p + V::new(0.24, 1.94, 0.24),
            })
            .into_iter()
            .collect::<Vec<_>>();
        let tx = BlockTransaction::begin(
            cmd.clone(),
            r,
            1.,
            &BlockAuthority {
                limit: c.wall.len(),
                permit: &|_| true,
                occupants: &bounds,
            },
        );
        let Ok(tx) = tx else {
            warn!("Clear the wall opening before editing");
            return false;
        };
        let host = self.host.take();
        self.task = Some(std::thread::spawn(move || {
            let mut host = match host {
                Some(h) => h,
                None => Host::open(&cmd.expected)?,
            };
            let product = host.prepare(&cmd)?;
            Ok((host, cmd, tx, product, bounds))
        }));
        true
    }
    fn reject(&mut self, c: &BlockCommand, e: BlockFailure) {
        warn!("Wall publication refused: {e:?}");
        self.host
            .as_mut()
            .unwrap()
            .finish(c, None)
            .expect("Host failed to discard");
    }
}
