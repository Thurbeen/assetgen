import { NAME_PATTERN } from "../schema/common.ts";
import { Refusal } from "./queue.ts";

const ASSET_NAME = new RegExp(NAME_PATTERN);

export function assertAssetName(asset: string) {
  if (!ASSET_NAME.test(asset))
    throw new Refusal(
      `${asset} is not an asset name: use letters, digits, ".", "_", "+" and "-", and start with a letter or a digit`,
    );
}
