"""PyInstaller entry for the optional local synthetic Native Messaging host."""
import sys
from pathlib import Path
from p4.native_host import main
if __name__=='__main__':
    root=Path(sys.executable).parent if getattr(sys,'frozen',False) else Path(__file__).parent
    sys.argv[1:1]=['--config',str(root/'p4-native.json')]
    main()
