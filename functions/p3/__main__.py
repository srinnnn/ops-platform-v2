"""Run the local fail-closed preview API for health and wiring checks."""

from argparse import ArgumentParser
from wsgiref.simple_server import make_server

from .api import create_application


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8733)
    args = parser.parse_args()
    with make_server("127.0.0.1", args.port, create_application()) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
