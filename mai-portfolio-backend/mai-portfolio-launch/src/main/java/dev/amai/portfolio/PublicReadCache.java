package dev.amai.portfolio;

import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.common.ViewPageVO;
import dev.amai.portfolio.common.event.PublicSiteCatalogChanged;
import dev.amai.portfolio.portfolio.entity.vo.PublicProjectVo;
import dev.amai.portfolio.portfolio.service.ProjectService;
import dev.amai.portfolio.redis.define.cache.RedisKeys;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.UUID;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.AfterReturning;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.reflect.MethodSignature;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.databind.json.JsonMapper;

/** 只缓存公开服务返回值，保留 MVC 校验、权限检查和每次请求自己的响应封装。 */
@Aspect
@Order(100) // 位于只读事务外层，命中时不占用数据库连接。
@Component
public class PublicReadCache {
    private static final Logger LOG = LoggerFactory.getLogger(PublicReadCache.class);
    // 浏览量由 POST 实时返回，含计数的 GET 允许两分钟内复用，避免每次阅读淘汰缓存。
    private static final Duration WITH_VIEWS_TTL = Duration.ofMinutes(2);
    // 资料、项目与目录依靠提交事件刷新，较长 TTL 只负责回收低频访问的槽位。
    private static final Duration CATALOG_TTL = Duration.ofMinutes(30);
    private static final int MAX_BYTES = 128 * 1024;
    private final RedissonClient redis;
    private final RedisKeys keys;
    private final JsonMapper json;
    private volatile UUID generation = UUID.randomUUID();

    public PublicReadCache(RedissonClient redis, RedisKeys keys, JsonMapper json) {
        this.redis = redis;
        this.keys = keys;
        this.json = json;
    }

    @TransactionalEventListener(fallbackExecution = true)
    public void invalidate(PublicSiteCatalogChanged event) {
        // 单实例每次启动和提交都换代。即使 Redis 离线或旧查询晚回填，也无法复活旧正文。
        generation = UUID.randomUUID();
    }

    // 下载开关和 slug 可以独立写入，不一定伴随文档发布事件。
    @AfterReturning("execution(* dev.amai.portfolio.blog.service.BlogService.saveProperties(..))")
    public void propertiesChanged() {
        generation = UUID.randomUUID();
    }

    @Around("execution(* dev.amai.portfolio.blog.service.BlogService.list(..)) || "
            + "execution(* dev.amai.portfolio.portfolio.service.ProjectService.list(..))")
    public Object list(ProceedingJoinPoint call) throws Throwable {
        var input = (ContentListRequest) call.getArgs()[0];
        if (input.getKeyword() != null || input.getStatus() != null
                || (input.getView() != null && !"PUBLIC".equals(input.getView()))) {
            return call.proceed();
        }
        boolean project = call.getTarget() instanceof ProjectService;
        String name = project ? "projects" : "blogs";
        return read(call, name + ":" + input.getPage() + ":" + input.sizeOrDefault(),
                project ? CATALOG_TTL : WITH_VIEWS_TTL);
    }

    @Around("execution(* dev.amai.portfolio.blog.service.BlogService.publicMeta(..))")
    public Object meta(ProceedingJoinPoint call) throws Throwable {
        // 自由组合的 slug 批量查询不占用全站目录缓存。
        return call.getArgs()[0] == null ? read(call, "meta", CATALOG_TTL) : call.proceed();
    }

    @Around("execution(* dev.amai.portfolio.portfolio.service.SiteProfileService.profile())")
    public Object profile(ProceedingJoinPoint call) throws Throwable {
        return read(call, "profile", CATALOG_TTL);
    }

    @Around("execution(* dev.amai.portfolio.blog.service.BlogService.publicArticle(..))")
    public Object article(ProceedingJoinPoint call) throws Throwable {
        String slug = (String) call.getArgs()[0];
        return slug.length() <= 128 ? read(call, "article:v2:" + slug, WITH_VIEWS_TTL) : call.proceed();
    }

    private Object read(ProceedingJoinPoint call, String identity, Duration ttl) throws Throwable {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            return call.proceed();
        }
        String key = keys.publicRead(identity);
        UUID current = generation;
        String prefix = current + ":" + identity.length() + ":" + identity + "\n";
        Object cached = lookup(call, key, prefix);
        if (cached != null && current.equals(generation)) {
            return cached;
        }
        // 业务异常原样传播，不缓存拒绝结果，也不因缓存故障重做业务查询。
        Object value = call.proceed();
        try {
            String payload = prefix + json.writeValueAsString(value);
            if (payload.getBytes(StandardCharsets.UTF_8).length <= MAX_BYTES) {
                redis.getBucket(key, StringCodec.INSTANCE).set(payload, ttl);
            }
        } catch (RuntimeException failure) {
            LOG.debug("Public cache write unavailable: {}", failure.getClass().getSimpleName());
        }
        return value;
    }

    private Object lookup(ProceedingJoinPoint call, String key, String prefix) {
        try {
            String value = redis.<String>getBucket(key, StringCodec.INSTANCE).get();
            if (value != null && value.startsWith(prefix)) {
                var method = ((MethodSignature) call.getSignature()).getMethod();
                // 项目列表声明为公私联合接口，反序列化时只允许公开卡片类型。
                var type = call.getTarget() instanceof ProjectService
                        ? json.getTypeFactory().constructParametricType(ViewPageVO.class, PublicProjectVo.class)
                        : json.getTypeFactory().constructType(method.getGenericReturnType());
                return json.readValue(value.substring(prefix.length()), type);
            }
        } catch (RuntimeException failure) {
            LOG.debug("Public cache read unavailable: {}", failure.getClass().getSimpleName());
        }
        return null;
    }
}
