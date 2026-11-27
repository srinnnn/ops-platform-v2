import logging
import os

import uvicorn

if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(name)s %(message)s')
    uvicorn.run('anf.app:create_app', factory=True, host='127.0.0.1', port=int(os.environ.get('ANF_PORT', '8765')))
