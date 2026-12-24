package dev.amai.portfolio;

import cn.dev33.satoken.SaManager;
import cn.dev33.satoken.config.SaTokenConfig;
import cn.dev33.satoken.context.SaTokenContext;
import cn.dev33.satoken.dao.SaTokenDao;
import cn.dev33.satoken.log.SaLog;
import cn.dev33.satoken.stp.StpInterface;

//临时 HTTP 实例会覆盖进程级 Sa-Token 组件，实例关闭后恢复已缓存的 MockMvc 上下文所用组件。
record SaTokenTestState(
        SaTokenConfig config,

        SaTokenContext context,

        SaTokenDao dao,

        SaLog log,

        StpInterface roles) implements AutoCloseable {
    static SaTokenTestState capture() {
        return new SaTokenTestState(SaManager.getConfig(), SaManager.getSaTokenContext(),
                SaManager.getSaTokenDao(), SaManager.getLog(), SaManager.getStpInterface());
    }

    @Override
    public void close() {
        SaManager.setConfig(config);
        SaManager.setSaTokenContext(context);
        SaManager.setStpInterface(roles);
        SaManager.setLog(log);
        SaManager.setSaTokenDao(dao);
    }
}
