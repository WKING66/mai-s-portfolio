package dev.amai.portfolio;

import io.swagger.v3.oas.annotations.Hidden;
import io.swagger.v3.oas.annotations.Operation;
import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.Map;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import org.redisson.api.RedissonClient;
import org.redisson.api.redisnode.RedisNodes;
import org.redisson.client.RedisException;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.dao.DataAccessException;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@Hidden
@RestController
@RequestMapping("/health")
class HealthController {
    private final JdbcTemplate jdbc;
    private final RedissonClient redis;
    private final Semaphore probeSlot = new Semaphore(1);
    private volatile boolean started;

    HealthController(JdbcTemplate jdbc, RedissonClient redis) {
        this.jdbc = jdbc;
        this.redis = redis;
    }

    @EventListener(ApplicationReadyEvent.class)
    void markStarted() {
        started = true;
    }

    @Operation(summary = "本机进程探活")
    @GetMapping("/live")
    ResponseEntity<Map<String, String>> live(HttpServletRequest request) {
        return local(request) ? ResponseEntity.ok(Map.of("status", "live")) : ResponseEntity.notFound().build();
    }

    @Operation(summary = "本机业务池与 Redis 只读就绪检查")
    @GetMapping("/ready")
    ResponseEntity<Map<String, String>> ready(HttpServletRequest request) {
        if (!local(request)) {
            return ResponseEntity.notFound().build();
        }
        if (!started) {
            return unavailable("STARTING");
        }
        if (!probeSlot.tryAcquire()) {
            return unavailable("PROBE_BUSY");
        }
        return awaitProbe();
    }

    private ResponseEntity<Map<String, String>> awaitProbe() {
        // JDBC 同步 I/O 可能晚于探针返回。检查结束前保持占位，避免积累后台检查和借用连接。
        FutureTask<ResponseEntity<Map<String, String>>> probe = new FutureTask<>(this::checkDependencies);
        Thread.startVirtualThread(() -> {
            try {
                probe.run();
            } finally {
                probeSlot.release();
            }
        });
        try {
            return probe.get(2, TimeUnit.SECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return unavailable("PROBE_INTERRUPTED");
        } catch (TimeoutException | ExecutionException error) {
            return unavailable("PROBE_UNAVAILABLE");
        } finally {
            probe.cancel(true);
        }
    }

    private ResponseEntity<Map<String, String>> checkDependencies() {
        try {
            jdbc.query("SELECT id FROM site_config LIMIT 1", (row, index) -> row.getLong(1));
        } catch (DataAccessException error) {
            return unavailable("DATABASE_UNAVAILABLE");
        }
        // PING 不调用额度脚本，不发许可，也不会初始化或修改窗口。
        try {
            if (!redis.getRedisNodes(RedisNodes.SINGLE).pingAll(500, TimeUnit.MILLISECONDS)) {
                return unavailable("REDIS_UNAVAILABLE");
            }
        } catch (RedisException error) {
            return unavailable("REDIS_UNAVAILABLE");
        }
        return ResponseEntity.ok(Map.of("status", "ready"));
    }

    private static boolean local(HttpServletRequest request) {
        // Connector 提供远端地址。只接收回环地址，禁用通过站点代理转发的探针。
        if (request.getHeader("X-Forwarded-For") != null || request.getHeader("Forwarded") != null) {
            return false;
        }
        try {
            return InetAddress.getByName(request.getRemoteAddr()).isLoopbackAddress();
        } catch (UnknownHostException error) {
            return false;
        }
    }

    private static ResponseEntity<Map<String, String>> unavailable(String reason) {
        return ResponseEntity.status(503).body(Map.of("status", "unavailable", "reason", reason));
    }
}
