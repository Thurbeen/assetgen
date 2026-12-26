# Thurcast

<img src="brand/icon.svg" width="72" height="72" alt="">

**Tell your coding agent what your game needs. Approve the picture. Get a 3D model you can use.**

Thurcast is a workshop for game assets that runs on your computer. Your agent does the work from the chat, and a page in your browser shows every picture, model and version.

<a href="https://github.com/Thurbeen/thurcast/releases/tag/media-demo-1"><img src="https://github.com/Thurbeen/thurcast/releases/download/media-demo-1/thurcast-loop.webp" width="800" alt="A bloodhound in a red coat: first the picture, then the mesh, then the 3D model walking"></a>

**[Watch the demo video](https://github.com/Thurbeen/thurcast/releases/tag/media-demo-1)**

## What it does for you

### Start with a sentence

Ask for a character or a prop in the chat you already use. Your agent collects ideas, proposes an art direction and draws the pictures.

<img src="https://github.com/Thurbeen/thurcast/releases/download/media-demo-1/chat.jpg" width="640" alt="A chat: a person asks for a bloodhound constable, the agent answers with the commands it ran">

### You decide what goes on

You confirm the direction, approve the pictures and approve the models, in the chat or on the page. Say what is wrong, and you get a new version. The old ones stay.

<img src="https://github.com/Thurbeen/thurcast/releases/download/media-demo-1/review.jpg" width="640" alt="The Review page: the picture of the constable, with the buttons Approve and Ask for a redo">

### Look at it from every side

Turn the model, see its mesh and its texture, and play its movements in the browser. The result is a `.glb` file, which game engines and Blender open.

<img src="https://github.com/Thurbeen/thurcast/releases/download/media-demo-1/model.jpg" width="640" alt="The 3D model of the constable with its triangle lines">

### Rent a big GPU, with a limit

Small models are made on your own graphics card. For detailed ones, Thurcast can rent a GPU and delete the machine when the work is done. You set the most it may spend.

## Try it

This example needs no graphics card and no account. It draws flat test pictures, so you can look around first. You need git, [Node 26 or later](https://nodejs.org/) and [uv](https://docs.astral.sh/uv/).

```sh
git clone https://github.com/Thurbeen/thurcast.git && cd thurcast
(cd workers/klein && uv sync --locked)
(cd core && npm ci) && (cd dashboard && npm ci && npm run build)
node examples/tabletop/demo.ts ~/tabletop          # a new folder
node dashboard/src/server.ts --config ~/tabletop/_pipeline/dashboard.json
```

Open <http://127.0.0.1:8780>.

To make real models, [set up your graphics card](docs/local-pipeline.md#install): Linux and an NVIDIA card with 8 GB or more. Then give your coding agent the command and the skill:

```sh
uv tool install --editable .
npx skills add Thurbeen/thurcast
```

## What it costs

| | |
| --- | --- |
| Thurcast | Nothing. No account. |
| Models on your own graphics card | Nothing. They are open-weight models. |
| A rented GPU | What the provider bills. One [measured run](docs/dense-shapes.md#time-and-cost) made 12 detailed shapes for $0.73, on a GPU at $0.59 an hour. |

Renting is off until you turn it on and set a limit for all rentals together. Before Thurcast asks for a machine, it checks the expected cost, and it does not rent when that would pass your limit. A machine also has a longest running time. Your agent starts no rental until you allow it an amount, and the commands that change your limits are for a person only. [How the limits work](docs/rental.md)

## Read more

- [All docs](docs/README.md)
- [How a model is made](docs/local-pipeline.md), step by step
- [The page in your browser](docs/dashboard.md)
- [Models and their licences](docs/local-pipeline.md#models-and-licences)
- [Work on Thurcast itself](docs/ci.md)
