package ru.epic.capes;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.destroystokyo.paper.profile.PlayerProfile;
import com.destroystokyo.paper.profile.ProfileProperty;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Плащи от лаунчера EPIC.
 *
 * Бэкенд лаунчера (GET /api/capes) отдаёт маппинг ник -> URL текстуры.
 * Плагин опрашивает его по таймеру и при входе игрока подставляет текстуру
 * в профиль (AsyncPlayerPreLoginEvent — Paper позволяет менять профиль ДО
 * отправки логин-пакета): клиент получает плащ при самом входе, плащ видят
 * все игроки, включая ванильные клиенты.
 *
 * Свойства профиля на offline-сервере не подписываются — клиент принимает
 * неподписанную текстуру (тот же механизм, что у SkinsRestorer для скинов).
 * Существующий SKIN из профиля сохраняется — меняется только CAPE.
 */
public final class EpicCapesPlugin extends JavaPlugin implements Listener {

    private static final Gson GSON = new Gson();

    /** ник (lowercase) -> URL текстуры плаща */
    private final Map<String, String> capes = new ConcurrentHashMap<>();

    private String apiUrl;
    private long pollSeconds;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        apiUrl = trimTrailingSlash(getConfig().getString("api-url",
                "https://epic-launcher-server-main.layero.app"));
        pollSeconds = Math.max(5, getConfig().getLong("poll-seconds", 15));

        Bukkit.getPluginManager().registerEvents(this, this);
        if (getCommand("capes") != null) getCommand("capes").setExecutor(this);
        // первый опрос через 2 с, дальше по расписанию (всё в async-потоке)
        Bukkit.getScheduler().runTaskTimerAsynchronously(this, this::refreshCapes,
                40L, pollSeconds * 20L);
        // в консоль пишем только при проблемах (см. refreshCapes / onPreLogin)
    }

    /** /capes — статус плагина прямо в игре (диагностика без консоли хостинга). */
    @Override
    public boolean onCommand(CommandSender sender, Command cmd, String label, String[] args) {
        sender.sendMessage("EPIC_Capes: в списке " + capes.size() + " плащ(ев), api " + apiUrl + "/api/capes");
        if (sender instanceof Player) {
            String url = capes.get(((Player) sender).getName().toLowerCase());
            sender.sendMessage(url != null
                    ? "Твой плащ: " + url
                    : "Тебе плащ не назначен — выбери его во вкладке «Плащи» лаунчера");
        }
        return true;
    }

    @Override
    public void onDisable() {
        capes.clear();
    }

    /** Подстановка плаща в профиль ДО логин-пакета — плащ виден с момента входа. */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onPreLogin(AsyncPlayerPreLoginEvent event) {
        if (event.getLoginResult() != AsyncPlayerPreLoginEvent.Result.ALLOWED) return;
        String nick = event.getName();
        String capeUrl = capes.get(nick.toLowerCase());
        if (capeUrl == null) return;
        try {
            PlayerProfile profile = event.getPlayerProfile();
            String textures = buildTexturesValue(profile, nick, capeUrl);
            // снять старое свойство textures и поставить наше (SKIN сохранён)
            profile.removeProperty("textures");
            profile.setProperty(new ProfileProperty("textures", textures));
            event.setPlayerProfile(profile);
        } catch (Exception e) {
            getLogger().warning("Не удалось применить плащ к " + nick + ": " + e.getMessage());
        }
    }

    /** value свойства textures: существующие текстуры профиля (SKIN и пр.) + наш CAPE. */
    private String buildTexturesValue(PlayerProfile profile, String nick, String capeUrl) throws IOException {
        JsonObject textures = new JsonObject();
        // у Paper-профиля нет getProperty — ищем textures в наборе свойств
        ProfileProperty old = null;
        for (ProfileProperty p : profile.getProperties()) {
            if ("textures".equals(p.getName())) { old = p; break; }
        }
        if (old != null && old.getValue() != null && !old.getValue().isEmpty()) {
            try {
                JsonObject prev = GSON.fromJson(
                        new String(Base64.getDecoder().decode(old.getValue()), StandardCharsets.UTF_8),
                        JsonObject.class);
                JsonObject prevTex = prev != null ? prev.getAsJsonObject("textures") : null;
                if (prevTex != null) {
                    if (prevTex.has("SKIN")) textures.add("SKIN", prevTex.get("SKIN"));
                    if (prevTex.has("ELYTRA")) textures.add("ELYTRA", prevTex.get("ELYTRA"));
                }
            } catch (Exception ignored) {
                // битое чужое свойство не должно мешать плащу
            }
        }
        JsonObject capeObj = new JsonObject();
        capeObj.addProperty("url", capeUrl);
        textures.add("CAPE", capeObj);
        return wrapTextures(profile.getId(), nick, textures);
    }

    /** Оборачивает textures в формат свойства Mojang и кодирует в base64. */
    private String wrapTextures(java.util.UUID id, String nick, JsonObject textures) {
        JsonObject root = new JsonObject();
        root.addProperty("timestamp", System.currentTimeMillis());
        root.addProperty("profileId", id.toString().replace("-", ""));
        root.addProperty("profileName", nick);
        root.add("textures", textures);
        return Base64.getEncoder().encodeToString(GSON.toJson(root).getBytes(StandardCharsets.UTF_8));
    }

    /** Опрос бэкенда: GET /api/capes -> {"assignments": {"ник": "url"}}. */
    private void refreshCapes() {
        try {
            HttpURLConnection conn = (HttpURLConnection) URI.create(apiUrl + "/api/capes")
                    .toURL().openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code != 200) {
                getLogger().warning("Не удалось обновить список плащей: HTTP " + code);
                return;
            }
            String body = readAll(conn.getInputStream());
            JsonObject obj = GSON.fromJson(body, JsonObject.class);
            JsonObject assignments = obj.getAsJsonObject("assignments");
            if (assignments == null) return;
            Map<String, String> next = new HashMap<>();
            for (Map.Entry<String, JsonElement> entry : assignments.entrySet()) {
                String nick = entry.getKey();
                String url = entry.getValue().getAsString();
                if (nick != null && url != null && !url.isEmpty()) {
                    next.put(nick.toLowerCase(), url);
                }
            }
            capes.clear();
            capes.putAll(next);
            // успешное обновление в консоль не пишем
        } catch (Exception e) {
            getLogger().warning("Не удалось обновить список плащей: " + e.getMessage());
        }
    }

    private static String readAll(InputStream in) throws IOException {
        byte[] buf = in.readAllBytes();
        in.close();
        return new String(buf, StandardCharsets.UTF_8);
    }

    private static String trimTrailingSlash(String s) {
        if (s == null) return "";
        return s.replaceAll("/+$", "");
    }
}
