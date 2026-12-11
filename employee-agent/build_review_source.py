"""Build only a source candidate; no network, dependencies, GUI or OS registration."""
import argparse
from pathlib import Path
from source_candidate import build_source_candidate


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True, help='必须尚不存在的绝对输出目录')
    print(build_source_candidate(parser.parse_args().output))
