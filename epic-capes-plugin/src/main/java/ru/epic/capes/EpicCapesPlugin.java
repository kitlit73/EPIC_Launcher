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
import org.bukkit.event.player.PlayerJoinEvent;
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
 * Плащ доставляется двумя путями:
 *  1) инъекция текстур в профиль ДО логин-пакета (AsyncPlayerPreLoginEvent,
 *     Paper позволяет менять профиль) — плащ виден с самого входа;
 *  2) повторное применение живому профилю через 1 c после захода и при каждом
 *     обновлении списка (Player#setPlayerProfile) — работает даже если первый
 *     путь не сработал (новые версии Paper), и плащ появляется без перезахода.
 *
 * Свойство textures отдаётся без подписи — клиенты принимают неподписанные
 * текстуры (тот же механизм, что у SkinsRestorer). SKIN/ELYTRA из существующего
 * профиля сохраняются — меняется только CAPE.
 *
 * Консоль: тихая по умолчанию; при verbose: true в config.yml пишет обновления
 * списка и применения. Ошибки пишутся всегда.
 */
public final class EpicCapesPlugin extends JavaPlugin implements Listener {

    private static final Gson GSON = new Gson();

    /** ник (lowercase) -> URL текстуры плаща */
    private final Map<String, String> capes = new ConcurrentHashMap<>();

    private String apiUrl;
    private long pollSeconds;
    private boolean verbose;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        apiUrl = trimTrailingSlash(getConfig().getString("api-url",
                "https://epic-launcher-server-kirillzabir1-hgax.onreza.app"));
        pollSeconds = Math.max(5, getConfig().getLong("poll-seconds", 15));
        verbose = getConfig().getBoolean("verbose", false);

        Bukkit.getPluginManager().registerEvents(this, this);
        if (getCommand("capes") != null) getCommand("capes").setExecutor(this);
        // первый опрос через 2 с, дальше по расписанию (всё в async-потоке)
        Bukkit.getScheduler().runTaskTimerAsynchronously(this, this::refreshCapes,
                40L, pollSeconds * 20L);
        if (verbose) getLogger().info("EPIC_Capes: api " + apiUrl + "/api/capes, опрос каждые " + pollSeconds + " c");
    }

    @Override
    public void onDisable() {
        capes.clear();
    }

    /** /capes — статус; /capes apply [ник] — применить плащ живому игроку (для диагностики). */
    @Override
    public boolean onCommand(CommandSender sender, Command cmd, String label, String[] args) {
        if (args.length >= 1 && args[0].equalsIgnoreCase("apply")) {
            if (!(sender instanceof Player) && args.length < 2 || (sender instanceof Player) && !sender.isOp()) {
                sender.sendMessage("Использование: /capes apply <ник> (консоль или оператор)");
                return true;
            }
            String nick = args.length >= 2 ? args[1] : ((Player) sender).getName();
            Player target = Bukkit.getPlayerExact(nick);
            if (target == null) {
                sender.sendMessage("Игрок " + nick + " не на сервере");
                return true;
            }
            String url = capes.get(nick.toLowerCase());
            if (url == null) {
                sender.sendMessage("В списке нет плаща для " + nick + " (всего плащей: " + capes.size() + ")");
                return true;
            }
            applyLive(target, url);
            sender.sendMessage("Плащ применён к " + nick + " — проверь со второго клиента (F5)");
            return true;
        }
        sender.sendMessage("EPIC_Capes: в списке " + capes.size() + " плащ(ев), api " + apiUrl + "/api/capes");
        if (sender instanceof Player) {
            String url = capes.get(((Player) sender).getName().toLowerCase());
            sender.sendMessage(url != null
                    ? "Твой плащ: " + url
                    : "Тебе плащ не назначен — выбери его во вкладке «Плащи» лаунчера");
        }
        return true;
    }

    /** Подстановка плаща в профиль ДО логин-пакета — плащ виден с момента входа. */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onPreLogin(AsyncPlayerPreLoginEvent event) {
        if (event.getLoginResult() != AsyncPlayerPreLoginEvent.Result.ALLOWED) return;
        String nick = event.getName();
        String capeUrl = capes.get(nick.toLowerCase());
        if (capeUrl == null) {
            if (verbose) getLogger().info("Вход " + nick + ": плаща в списке нет (" + capes.size() + " записей)");
            return;
        }
        try {
            PlayerProfile profile = event.getPlayerProfile();
            String textures = buildTexturesValue(profile, nick, capeUrl);
            // снять старое свойство textures и поставить наше (SKIN сохранён)
            profile.removeProperty("textures");
            profile.setProperty(new ProfileProperty("textures", textures));
            event.setPlayerProfile(profile);
            if (verbose) getLogger().info("Плащ применён при входе: " + nick + " -> " + capeUrl);
        } catch (Exception e) {
            getLogger().warning("Не удалось применить плащ к " + nick + " при входе: " + e.getMessage());
        }
    }

    /** Страховка: повторное применение живому профилю через 1 c после захода. */
    @EventHandler
    public void onJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        String url = capes.get(player.getName().toLowerCase());
        if (url == null) return;
        Bukkit.getScheduler().runTaskLater(this, () -> {
            String fresh = capes.get(player.getName().toLowerCase());
            if (fresh != null && player.isOnline()) applyLive(player, fresh);
        }, 20L);
    }

    /** Live-применение: обновлённый профиль уходит всем зрителям (механизм SkinsRestorer). */
    private void applyLive(Player player, String capeUrl) {
        try {
            PlayerProfile profile = player.getPlayerProfile();
            String textures = buildTexturesValue(profile, player.getName(), capeUrl);
            profile.removeProperty("textures");
            profile.setProperty(new ProfileProperty("textures", textures));
            player.setPlayerProfile(profile);
            if (verbose) getLogger().info("Плащ применён live: " + player.getName() + " -> " + capeUrl);
        } catch (Exception e) {
            getLogger().warning("Не удалось применить плащ к " + player.getName() + ": " + e.getMessage());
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
            // тем, у кого плащ изменился/появился и кто уже онлайн — применяем live (в главном потоке)
            for (Player online : Bukkit.getOnlinePlayers()) {
                String fresh = next.get(online.getName().toLowerCase());
                String current = capes.get(online.getName().toLowerCase());
                if (fresh != null && !fresh.equals(current)) {
                    Bukkit.getScheduler().runTask(this, () -> applyLive(online, fresh));
                }
            }
            capes.clear();
            capes.putAll(next);
            if (verbose) getLogger().info("Список плащей обновлён: " + next.size() + " шт.");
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
