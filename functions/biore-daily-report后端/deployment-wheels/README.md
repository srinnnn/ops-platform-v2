# 部署依赖缓存

此目录可由`python scripts/prepare_deployment_wheels.py`填充Linux x86_64、Python3.12对应的生产和构建wheel。
脚本只下载uv.lock中已锁定的官方文件并核验SHA-256，不复制本机虚拟环境。
wheel及校验清单不提交Git；需要离线构建时单独通过SSH传输并设置`BIORE_OFFLINE_BUILD=1`。
Docker通过只读构建挂载使用该目录，不把缓存目录打入最终镜像。
