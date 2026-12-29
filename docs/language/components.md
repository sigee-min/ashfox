# Components and sockets

Components package model geometry with explicit parameters and typed ports.
An assembly instantiates them with `use`. Contracts are nominal: two contracts
with identical fields but different declaration identities are not interchangeable.
You can import shared rigs and skeletons directly from `"std/model/rig/..."` (`ashfox library std list model/rig`),
or start from the [complete model](model.md#complete-source) for rig contracts (`joint`, `channels`, `limits`, `chain`, `ik_limb`, `anchor`), skeleton `parent_origin` binds, and surfaces.

A component may contain at most one `geometry` block. Put all its geometry statements inside that block.

## Parameters

Declare each parameter in the component body with `param name: type;` or
`param name: type = default;`. The `use instance : module.Component` block
supplies values and port bindings. Each required parameter and port needs
one assignment. See [closed value types](values.md#closed-value-types).

Fragment replacing the complete model's `Body` component:

```text
export component Body {
  param size: vec3<unit> = (4u, 4u, 4u);
  param height_scale: number = 1.0;
  requires rig skeleton: SampleRig;
  requires surface skin: Skin;
  bind bone root to skeleton.root;
  geometry {
    bone root {
      cube body {
        at = (-2u, 0u, -2u);
        size = size * height_scale;
        surface = skin.body;
      }
    }
  }
}
```

Its instance in `model sample`:

```text
use body : Body { height_scale = 1.5;
  skeleton = SampleRig;
  skin = red;
};
```

Parameter references are local names such as `size`. Designs use qualified names
such as `Dimensions.size`. Changing a geometric parameter does not automatically
resize a surface contract; update or parameterize the shared design as well.
Unknown, duplicate, missing and incorrectly typed parameter values fail.

## Port and binding reference

| Declaration or binding | Meaning |
| --- | --- |
| `requires rig skeleton: Rig;` | Rig port that must match the selected skeleton's rig contract |
| `requires surface skin: Skin;` | Surface port requiring that exact surface contract |
| `requires socket mount: Mount;` | Attachment endpoint requiring one incoming connection |
| `provides socket hand: Mount capacity = one;` | Provider accepting one connection; `many` allows several |
| `bind bone root to skeleton.root;` | Bind a component geometry bone to a joint through the rig port |
| `bind socket mount to bone anchor { frame { … } }` | Bind a component socket endpoint to a geometry bone with an explicit local frame |
| Instance `skeleton = Rig;` | Select the rig contract for the component port; it must match the assembly skeleton |
| Instance `skin = concrete_surface;` | Supply a concrete surface that implements the required contract |
| `connect body.hand -> shield.mount;` | Connect a provided endpoint to a required endpoint |

The assembly's `skeleton = ConcreteSkeleton;` selects the implementation.
The `use` block's rig-port binding names its **rig contract**, not the skeleton.
Socket ports are satisfied by `connect`, not by direct property binding.
Only socket providers participate in `connect`; provided ports cannot receive
an assembly binding. Use required rig/surface ports for those dependencies.

## Socket contracts and frames

Fragment inside a model unit:

```text
export resource Mount : socket_contract {
  handedness = right;
  frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
}
```

A frame has three signed orthogonal axes. Socket contracts declare orientation
and handedness (`right` or `left`). Concrete endpoints also supply an origin.
The endpoint's frame need not be textually identical to the contract; its
handedness must agree.

Fragment inside a component with geometry bone `anchor`:

```text
requires socket mount: Mount;
bind socket mount to bone anchor {
  frame {
    at = (0u, 0u, 0u);
    x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1);
  }
}
```

For a provider, declare `provides socket hand: Mount capacity = one;` and bind
`hand` to its geometry bone using the same endpoint syntax. A rig can also
declare a socket tied to one of its own joints:

```text
socket hand: Mount {
  joint = root;
  capacity = one;
  frame {
    at = (0u, 0u, 0u);
    x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1);
  }
}
```

## Placement and validation

Rig-bound geometry follows the selected skeleton. Do not add a conflicting
`at`, `rotate` or `pivot` to the directly bound geometry bone. A socket-owned
component is placed by its connection. Its declared endpoint determines which
local point aligns with the provider; nearby geometry is never an implicit bind.

Every required socket needs exactly one provider. Providers respect `one` or
`many` capacity. Contract mismatches, missing endpoints, multiple attachment
authorities and connection cycles fail. Connections are directional:
`provider.port -> required.port`.

Skeleton `parent_origin` uses the parent joint's frame; geometry `at` and
socket-frame `at` have their own local spaces. See
[rigs and skeletons](model.md#4-rigs-and-skeletons) before authoring offsets.
After changing attachment locations, inspect both rest pose and every motion.

## Interchangeable face parts

Run `ashfox docs animation --json` and read `result.motions`. For one module,
`ashfox library std show model/motion/humanoid/bow --json` lists each clip in
`result.detailedExports`, including clips with no expression tracks. Match the
rig in `target` and the clips bound in `motions`. For each slot, combine the
`variants` from those clips' `expressions`, including any `via` stages. Include
the ambient clip only when you bind it.

For example, bind `draw = bow.biped_bow_draw`, `aim_hold = bow.biped_bow_aim_hold`
and `release = bow.biped_bow_release`. In each interchangeable head component,
put this patch on the front of a cube with palette key `k`.

```text
patch face {
  face = north; at = (0px, 0px); initial = neutral;
  variant neutral { rows = ["k..k"]; }
  variant angry { rows = ["kkkk"]; }
}
```

Binding only `bow.biped_bow_idle` needs no face patch. When a variant is missing,
`ashfox check` names the selected clip, bound slot and exact ID to declare.
