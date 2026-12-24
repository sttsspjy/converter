"""converter-cli: Converter from a command line. See converter/cli.py."""
import os
import sys

from converter.cli import main

if __name__ == '__main__':
    code = main()
    sys.stdout.flush()
    # Not sys.exit: a thread that still waits on standard input would hold it up.
    os._exit(code)
