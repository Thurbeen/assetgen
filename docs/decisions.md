# Decisions

What the design proposed, what it asked the owner, what the owner answered, and what is still open.

## The proposal in five decisions

- **One language: TypeScript.** Store, runner, mesh checks and dashboard in TypeScript on Node. The dashboard already is, and the mesh tools that matter ship as npm packages.
- **Python only inside workers.** PyTorch inference and Blender stay Python, behind one job contract: files in, files out, no pipeline logic, no store access.
- **3D route by asset class.** Characters stay code-authored on the shared rigs, now with an AI mesh as reference and an AI texture. Rigid assets take an AI mesh through retopology and baking. A six-asset bake-off decides before anything scales.
- **Local and rented GPUs, same workers.** Every GPU worker is one container that runs on the RTX 2080 or on a rented GPU; a batch chooses. No stage is tied to one place: the 3D models run locally whenever a variant fits the card. Rented GPUs are created per batch and deleted when the queue empties, under a hard budget ceiling.
- **Fleet runs the agents.** Fleet has no plain job kind, so batches run in assetgen's own runner and report to a Fleet Board. QA, fixer and coder agents stay Fleet Tasks.

## What the design asked the owner

### 1. The 3D route

- **A, recommended:** run the six-asset bake-off across the three routes, then fix the route per asset class from its results.
- **B:** commit now to hybrid for characters and AI mesh with retopology for rigid assets, no bake-off.
- **C:** code-authored for everything.
- **D:** AI mesh for everything.

### 2. Cloud provider and budget ceiling

- **A, recommended:** RunPod Pods driven by the runner, with a ceiling of $50 covering the bake-off and the first full pass; the owner creates the account.
- **B:** Vast.ai interruptible, cheapest, less predictable.
- **C:** an EU provider (Scaleway or Nebius) at a higher price.
- **D:** no rental yet: the bake-off uses a hosted API for the shape step, a few dollars.

The owner could name another ceiling if $50 was wrong.

### 3. Order of work

- **A, recommended:** foundation first (units 1 and 2), then the bake-off and the workers in parallel.
- **B:** bake-off first on the current Python code, port afterwards.
- **C:** hold all 3D work until the 577 waiting concepts are reviewed, and migrate the concept pipeline meanwhile.

## What the owner decided

The owner answered after reading revision 8 of the design:

> Go ahead with full implementation, we can consider we are using runpod (we wont buy anything yet)

- **3D route.** The six-asset bake-off across the three routes. Every stage that fits runs locally on the RTX 2080. Rented-GPU runs wait until the owner buys.
- **Provider.** RunPod. Nothing is bought and no account exists. The RunPod integration is built against its API contract in stub or dry-run mode. The budget ceiling is a setting with no value yet. Rentals stay disabled until the owner enables them.
- **Order.** Store contract and runner first, then the bake-off and the workers in parallel.

## Still open with the owner

- Whether the rented-instance agent is written in Go. It is TypeScript until answered. The case for each is in [architecture](architecture.md#where-go-would-still-earn-a-place).
- Whether style training (unit 17) stays optional. It is optional until answered.
