# Tabletop: an example project

A made-up board-game project that shows thurcast with its own kinds, views, pose and style, and nothing from any real game. [`project.json`](project.json) is its project config, [`assets.json`](assets.json) the assets of one batch. [docs/project-config.md](../../docs/project-config.md) says how a project is set up, and `core/schemas/project.schema.json` holds the fields.

`node examples/tabletop/demo.ts STORE` runs the batch, its concept and views stages, into a new store with the klein worker's stand-in model, which needs no GPU, and writes a dashboard config for it at `STORE/_pipeline/dashboard.json`. The runner's checks stand in for QA, so every drawn view goes to review. The [README](../../README.md#try-it) shows the commands.

The page then shows five places: Ideas collects what the project should look like, Pipeline the steps that ran, Review every decision that waits for you, Assets every asset, and Activity each step of the run.
