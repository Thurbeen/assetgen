import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")

from assetsmith_klein.server import main

if __name__ == "__main__":
    main(sys.argv[1:])
