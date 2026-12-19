import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")

from assetsmith_klein.turns.stage import main

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
