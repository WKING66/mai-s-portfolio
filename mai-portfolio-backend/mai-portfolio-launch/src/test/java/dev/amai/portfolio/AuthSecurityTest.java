package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.dev33.satoken.stp.StpUtil;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.security.password.PasswordHasher;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.system.entity.domain.UserAccountDO;
import dev.amai.portfolio.system.enums.AccountStatus;
import dev.amai.portfolio.system.enums.AccountType;
import dev.amai.portfolio.system.mapper.UserAccountMapper;
import jakarta.servlet.http.Cookie;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.UUID;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.request.RequestPostProcessor;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.json.JsonMapper;

@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("dev")
@EnabledIfEnvironmentVariable(named = "PSQL_PASSWORD", matches = ".+")
@EnabledIfEnvironmentVariable(named = "OWNER_PASSWORD", matches = ".+")
class AuthSecurityTest extends AuthKeyTestSupport {
    private final RequestPostProcessor clientAddress = LoginTestClient.newClientAddress();

    @Autowired MockMvc mvc;
    @Autowired JsonMapper json;
    @Autowired UserAccountMapper accounts;
    @Autowired PasswordHasher passwords;

    @Test
    @Transactional
    void ownerCookieNeedsCsrfForLogout() throws Exception {
        String testPassword = "test-only-admin-password-2026";
        UserAccountDO owner = findAccount("owner");
        owner.setPasswordHash(passwords.encode(testPassword));
        accounts.updateById(owner);
        mvc.perform(delete("/api/v1/auth/session")).andExpect(status().isUnauthorized());
        mvc.perform(delete("/api/v1/auth/session"))
            .andExpect(jsonPath("$.code").value("UNAUTHENTICATED"))
            .andExpect(jsonPath("$.data").doesNotExist())
            .andExpect(jsonPath("$.details.length()").value(0));
        String body = LoginTestClient.encryptedLoginBody(json, "owner", testPassword);
        var login = mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON)
                .content(body))
            .andExpect(status().isOk()).andReturn();
        Cookie cookie = login.getResponse().getCookie("portfolio_session");
        assertThat(cookie).isNotNull();
        assertThat(cookie.isHttpOnly()).isTrue();

        var session = mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk()).andReturn();
        var match = Pattern.compile("\"csrfToken\":\"([^\"]+)\"")
            .matcher(session.getResponse().getContentAsString());
        assertThat(match.find()).isTrue();
        String csrf = match.group(1);
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie)
                .header("X-CSRF-Token", "wrong-csrf"))
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie)
                .header("X-CSRF-Token", csrf))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("OK"));
        mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.data.loggedIn").value(false));
    }

    @Test
    void invalidLoginInputUsesStableEnvelope() throws Exception {
        mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"username\":\"\",\"encryptedPassword\":\"\"}"))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIAL_PAYLOAD"))
            .andExpect(jsonPath("$.details.length()").value(2));
    }

    @Test
    void plaintextLoginIsRejectedAndCiphertextDoesNotUseOneTimeState() throws Exception {
        mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"username\":\"owner\",\"password\":\"plain-password\"}"))
            .andExpect(status().isBadRequest());

        String encryptedBody = LoginTestClient.encryptedLoginBody(json, "owner", "wrong-password");
        mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON).content(encryptedBody))
            .andExpect(status().isUnauthorized())
            .andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIALS"));
        mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON).content(encryptedBody))
            .andExpect(status().isUnauthorized())
            .andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIALS"));
    }

    @Test
    @Transactional
    void normalAccountCanUseCommonSessionButCannotAccessManagement() throws Exception {
        String password = "test-only-normal-password-2026";
        UserAccountDO normal = createNormalAccount(password);
        String body = LoginTestClient.encryptedLoginBody(json, normal.getUsername(), password);
        var login = mvc.perform(loginRequest()
                .header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON).content(body))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.data.username").value(normal.getUsername())).andReturn();
        Cookie cookie = login.getResponse().getCookie("portfolio_session");
        assertThat(cookie).isNotNull();
        String csrf = json.readTree(login.getResponse().getContentAsString())
            .path("data").path("csrfToken").asText();
        mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk()).andExpect(jsonPath("$.data.loggedIn").value(true));
        mvc.perform(get("/api/v1/tags").cookie(cookie))
            .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("FORBIDDEN"));
        mvc.perform(patch("/api/v1/profile").cookie(cookie)
                .header("X-CSRF-Token", csrf).contentType(MediaType.APPLICATION_JSON).content("{}"))
            .andExpect(status().isForbidden());
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie).header("X-CSRF-Token", "wrong"))
            .andExpect(status().isForbidden());
        mvc.perform(loginRequest().header("Origin", "https://outside.example")
                .contentType(MediaType.APPLICATION_JSON).content(body))
            .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("ORIGIN_INVALID"));
        mvc.perform(delete("/api/v1/auth/session").cookie(cookie).header("X-CSRF-Token", csrf))
            .andExpect(status().isOk());
        mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk()).andExpect(jsonPath("$.data.loggedIn").value(false));
        mvc.perform(get("/api/v1/tags").cookie(cookie)).andExpect(status().isUnauthorized());
    }

    @Test
    void disablingAnAccountRevokesItsSessionAndBlocksNewLogin() throws Exception {
        String password = "test-only-normal-password-2026";
        UserAccountDO account = createNormalAccount(password);
        try {
            String body = LoginTestClient.encryptedLoginBody(json, account.getUsername(), password);
            LoginSession session = login(body);
            changeAccessAsOwner(account.getId(), "{\"status\":\"DISABLED\"}");

            assertSessionRevoked(session);
            mvc.perform(loginRequest().header("Origin", "http://127.0.0.1:3000")
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.code").value("FORBIDDEN"));
        } finally {
            removeFixtureAccount(account);
        }
    }

    @Test
    void revokingOwnerRoleRequiresLoginAgainWithoutManagementAccess() throws Exception {
        String password = "test-only-admin-password-2026";
        UserAccountDO account = createAccount(password, AccountType.OWNER);
        try {
            String body = LoginTestClient.encryptedLoginBody(json, account.getUsername(), password);
            LoginSession original = login(body);
            mvc.perform(get("/api/v1/tags").cookie(original.cookie())).andExpect(status().isOk());

            changeAccessAsOwner(account.getId(), "{\"type\":\"NORMAL\"}");
            assertSessionRevoked(original);

            LoginSession replacement = login(body);
            mvc.perform(get("/api/v1/auth/session").cookie(replacement.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.loggedIn").value(true))
                    .andExpect(jsonPath("$.data.roles").isEmpty());
            mvc.perform(get("/api/v1/tags").cookie(replacement.cookie()))
                    .andExpect(status().isForbidden());
            mvc.perform(patch("/api/v1/profile").cookie(replacement.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, replacement.csrf())
                            .contentType(MediaType.APPLICATION_JSON).content("{}"))
                    .andExpect(status().isForbidden());
        } finally {
            removeFixtureAccount(account);
        }
    }

    private void changeAccessAsOwner(long accountId, String body) throws Exception {
        // 测试方法不持有外层事务，由管理写入实际提交并触发会话注销。
        LoginSession owner = login(LoginTestClient.encryptedLoginBody(json, "owner", System.getenv("OWNER_PASSWORD")));
        try {
            mvc.perform(patch(AuthConstants.ACCOUNT_PATH + "/{accountId}/access", accountId)
                            .cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf())
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isOk());
        } finally {
            mvc.perform(delete(AuthConstants.AUTH_SESSION_PATH).cookie(owner.cookie())
                            .header(AuthConstants.CSRF_HEADER_NAME, owner.csrf()))
                    .andExpect(status().isOk());
        }
    }

    private void assertSessionRevoked(LoginSession session) throws Exception {
        mvc.perform(get(AuthConstants.AUTH_SESSION_PATH).cookie(session.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.loggedIn").value(false));
        mvc.perform(get("/api/v1/tags").cookie(session.cookie()))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("UNAUTHENTICATED"));
    }

    private LoginSession login(String body) throws Exception {
        var response = mvc.perform(loginRequest().header("Origin", "http://127.0.0.1:3000")
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isOk()).andReturn().getResponse();
        Cookie cookie = response.getCookie(AuthConstants.SESSION_COOKIE_NAME);
        assertThat(cookie).isNotNull();
        String csrf = json.readTree(response.getContentAsString()).path("data").path("csrfToken").asText();
        return new LoginSession(cookie, csrf);
    }

    private MockHttpServletRequestBuilder loginRequest() {
        return post(AuthConstants.AUTH_SESSION_PATH).with(clientAddress);
    }

    private void removeFixtureAccount(UserAccountDO account) {
        StpUtil.logout(account.getId());
        accounts.deleteById(account.getId());
    }

    private UserAccountDO createNormalAccount(String password) {
        return createAccount(password, AccountType.NORMAL);
    }

    private UserAccountDO createAccount(String password, AccountType type) {
        LocalDateTime now = LocalDateTime.now(ZoneOffset.UTC);
        UserAccountDO account = new UserAccountDO();
        account.setUsername("test-auth-" + UUID.randomUUID());
        account.setType(type.code());
        account.setPasswordHash(passwords.encode(password));
        account.setStatus(AccountStatus.ENABLED.code());
        account.setCreatedAt(now);
        account.setUpdatedAt(now);
        accounts.insert(account);
        return account;
    }

    @Test
    @Transactional
    void removedFixtureAccountWithRevokedSessionIsAnonymous() throws Exception {
        String password = "test-only-normal-password-2026";
        UserAccountDO normal = createNormalAccount(password);
        String body = LoginTestClient.encryptedLoginBody(json, normal.getUsername(), password);
        var login = mvc.perform(loginRequest().header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON).content(body))
            .andExpect(status().isOk()).andReturn();
        Cookie cookie = login.getResponse().getCookie("portfolio_session");
        // 夹具移除显式撤销会话。普通请求从会话读取身份，库表删除本身不会撤销会话。
        removeFixtureAccount(normal);
        mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk()).andExpect(jsonPath("$.data.loggedIn").value(false));
        mvc.perform(get("/api/v1/auth/session").cookie(cookie))
            .andExpect(status().isOk()).andExpect(jsonPath("$.data.loggedIn").value(false));
        mvc.perform(get("/api/v1/tags").cookie(cookie)).andExpect(status().isUnauthorized());
    }

    @Test
    void unknownAccountInvalidCiphertextAndMissingOriginAreRejected() throws Exception {
        String body = LoginTestClient.encryptedLoginBody(json, "missing-auth-user", "wrong-password");
        mvc.perform(loginRequest().header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON).content(body))
            .andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIALS"));
        mvc.perform(loginRequest()
                .contentType(MediaType.APPLICATION_JSON).content(body))
            .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("ORIGIN_INVALID"));
        mvc.perform(loginRequest().header("Origin", "http://127.0.0.1:3000")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"username\":\"owner\",\"encryptedPassword\":\"not-base64\"}"))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIAL_PAYLOAD"));
        // 挑战接口已删除，不能将旧路由复活为认证能力。
        mvc.perform(get("/api/v1/auth/session/challenge")).andExpect(status().isNotFound());
        mvc.perform(get("/api/auth/public-key")).andExpect(status().isNotFound());
    }

    private record LoginSession(
            Cookie cookie,

            String csrf) {}

    private UserAccountDO findAccount(String username) {
        return accounts.selectOne(Wrappers.<UserAccountDO>lambdaQuery()
            .eq(UserAccountDO::getUsername, username));
    }
}
