obs = obslua

local SIGNAL_SOURCE_DEFAULT = "YT Chat TTS Signal"
local EPOCH_COUNTER_KEY = "signal_epoch_counter"
local MAX_EPOCH_COUNTER = 2147483647
local signal_source_name = SIGNAL_SOURCE_DEFAULT
local signal_seq = 0
local signal_source = nil
local script_settings = nil
local signal_epoch_counter = 0
local signal_epoch_prefix = ""
local signal_epoch = ""
local signal_epoch_checked = false
local signal_epoch_from_fresh_settings = false

local function sanitize_counter(value)
  local base = tonumber(value) or 0
  if base >= 1 and base <= MAX_EPOCH_COUNTER then
    return math.floor(base)
  end
  return 0
end

local function next_epoch_counter(current)
  local base = sanitize_counter(current)
  if base >= MAX_EPOCH_COUNTER then
    return 1
  end
  return base + 1
end

local function format_clock(value)
  if type(value) == "number" then
    if value == value and value > -math.huge and value < math.huge then
      return string.format("%.0f", value == 0 and 0 or value)
    end
    return "0"
  end
  if value == nil then
    return "0"
  end
  local text = tostring(value):match("^%s*(.-)%s*$") or ""
  text = text:gsub("[uUlL]+$", "")
  return text ~= "" and text or "0"
end

local function format_epoch(prefix, counter)
  return string.format("%s-%.0f", prefix, counter)
end

local function retain_script_settings(settings)
  if settings ~= nil then
    obs.obs_data_addref(settings)
  end
  if script_settings ~= nil then
    obs.obs_data_release(script_settings)
  end
  script_settings = settings
end

local function sync_epoch_counter(settings)
  if settings ~= nil and signal_epoch_counter > 0 then
    local stored = obs.obs_data_get_int(settings, EPOCH_COUNTER_KEY)
    if stored ~= signal_epoch_counter then
      obs.obs_data_set_int(settings, EPOCH_COUNTER_KEY, signal_epoch_counter)
    end
  end
end

local function read_source_epoch(source)
  local current = obs.obs_source_get_settings(source)
  if current == nil then
    return ""
  end
  local prev_epoch = obs.obs_data_get_string(current, "epoch") or ""
  obs.obs_data_release(current)
  return prev_epoch
end

local function ensure_distinct_epoch(source)
  local prev_epoch = read_source_epoch(source)
  if prev_epoch == "" then
    return
  end
  local old_epoch = signal_epoch
  if signal_epoch_from_fresh_settings then
    local prefix_dash = signal_epoch_prefix .. "-"
    if prev_epoch:sub(1, #prefix_dash) == prefix_dash then
      local suffix = prev_epoch:sub(#prefix_dash + 1)
      if suffix:match("^[1-9]%d*$") then
        local prev_gen = tonumber(suffix)
        if prev_gen ~= nil and prev_gen >= signal_epoch_counter and prev_gen < MAX_EPOCH_COUNTER then
          signal_epoch_counter = next_epoch_counter(prev_gen)
          signal_epoch = format_epoch(signal_epoch_prefix, signal_epoch_counter)
        end
      end
    end
    signal_epoch_from_fresh_settings = false
  end
  if signal_epoch == prev_epoch then
    signal_epoch_counter = next_epoch_counter(signal_epoch_counter)
    signal_epoch = format_epoch(signal_epoch_prefix, signal_epoch_counter)
  end
  if signal_epoch ~= old_epoch then
    signal_seq = 0
  end
end

-- Combine wall time, monotonic nanoseconds, and a persisted counter so reloads
-- in the same second (or even with a frozen clock) never reuse an epoch.
local function init_epoch(settings)
  local prev_counter = 0
  if settings ~= nil then
    prev_counter = sanitize_counter(obs.obs_data_get_int(settings, EPOCH_COUNTER_KEY))
  end
  local fresh_settings = prev_counter == 0 and signal_epoch_counter == 0
  if signal_epoch_counter > prev_counter then
    prev_counter = signal_epoch_counter
  end
  signal_epoch_counter = next_epoch_counter(prev_counter)
  signal_epoch_prefix = string.format("%s-%s", format_clock(os.time()), format_clock(obs.os_gettime_ns()))
  signal_epoch = format_epoch(signal_epoch_prefix, signal_epoch_counter)
  signal_seq = 0
  signal_epoch_checked = false
  signal_epoch_from_fresh_settings = fresh_settings

  local existing = obs.obs_get_source_by_name(signal_source_name)
  if existing ~= nil then
    ensure_distinct_epoch(existing)
    obs.obs_source_release(existing)
  end

  sync_epoch_counter(settings)
end

local HOTKEYS = {
  { id = "yt_chat_tts_pause_resume", label = "YT Chat TTS: Pause / Resume", action = "pause_resume" },
  { id = "yt_chat_tts_skip", label = "YT Chat TTS: Skip Current Message", action = "skip" },
  { id = "yt_chat_tts_clear", label = "YT Chat TTS: Clear TTS Queue", action = "clear_queue" },
  { id = "yt_chat_tts_toggle_stream", label = "YT Chat TTS: Toggle Stream Audio (Monitor / Output)", action = "toggle_stream_audio" },
}

local registered_hotkeys = {}

local function ensure_signal_source()
  if signal_source ~= nil then
    if obs.obs_source_removed(signal_source) then
      obs.obs_source_release(signal_source)
      signal_source = nil
      signal_epoch_checked = false
    else
      return signal_source
    end
  end

  local source = obs.obs_get_source_by_name(signal_source_name)
  if source ~= nil then
    signal_source = source
    signal_epoch_checked = false
    return signal_source
  end

  local settings = obs.obs_data_create()
  obs.obs_data_set_int(settings, "color", 0)
  obs.obs_data_set_int(settings, "width", 2)
  obs.obs_data_set_int(settings, "height", 2)
  signal_source = obs.obs_source_create("color_source_v3", signal_source_name, settings, nil)
  obs.obs_data_release(settings)
  signal_epoch_checked = false
  return signal_source
end

local function emit_signal(action)
  local source = ensure_signal_source()
  if source == nil then
    return
  end

  if signal_epoch == "" then
    init_epoch(nil)
  end
  if not signal_epoch_checked then
    ensure_distinct_epoch(source)
    signal_epoch_checked = true
    signal_epoch_from_fresh_settings = false
  end

  signal_seq = signal_seq + 1
  local settings = obs.obs_data_create()
  obs.obs_data_set_string(settings, "epoch", signal_epoch)
  obs.obs_data_set_string(settings, "yt_tts_action", action)
  obs.obs_data_set_int(settings, "seq", signal_seq)
  obs.obs_source_update(source, settings)
  obs.obs_data_release(settings)
end

local function make_callback(action)
  return function(pressed)
    if pressed then
      emit_signal(action)
    end
  end
end

function script_description()
  return "Global OBS Studio hotkeys for YT Chat TTS (Pause/Resume, Skip, Clear Queue, Toggle Stream Audio). Bind keys in Settings -> Hotkeys."
end

function script_properties()
  local props = obs.obs_properties_create()
  obs.obs_properties_add_text(
    props,
    "signal_source_name",
    "Signal Source Name (matches OBS_SIGNAL_INPUT_NAME)",
    obs.OBS_TEXT_DEFAULT
  )
  return props
end

function script_defaults(settings)
  obs.obs_data_set_default_string(settings, "signal_source_name", SIGNAL_SOURCE_DEFAULT)
end

local function apply_signal_source_name(settings)
  if settings == nil then
    return
  end
  local configured = obs.obs_data_get_string(settings, "signal_source_name") or ""
  local trimmed = configured:match("^%s*(.-)%s*$") or ""
  local next_name = trimmed ~= "" and trimmed or SIGNAL_SOURCE_DEFAULT
  if next_name ~= signal_source_name then
    if signal_source ~= nil then
      obs.obs_source_release(signal_source)
      signal_source = nil
    end
    signal_source_name = next_name
    signal_epoch_checked = false
  end
end

function script_update(settings)
  if settings == nil then
    return
  end
  sync_epoch_counter(settings)
  apply_signal_source_name(settings)
end

function script_load(settings)
  retain_script_settings(settings)
  apply_signal_source_name(settings)
  init_epoch(settings)
  for _, hk in ipairs(HOTKEYS) do
    local callback = make_callback(hk.action)
    local hotkey_id = obs.obs_hotkey_register_frontend(hk.id, hk.label, callback)
    if settings ~= nil then
      local saved_array = obs.obs_data_get_array(settings, hk.id)
      obs.obs_hotkey_load(hotkey_id, saved_array)
      obs.obs_data_array_release(saved_array)
    end
    registered_hotkeys[hk.id] = { id = hotkey_id, callback = callback }
  end
end

function script_save(settings)
  if settings == nil then
    return
  end
  sync_epoch_counter(settings)
  for _, hk in ipairs(HOTKEYS) do
    local entry = registered_hotkeys[hk.id]
    if entry ~= nil then
      local saved_array = obs.obs_hotkey_save(entry.id)
      obs.obs_data_set_array(settings, hk.id, saved_array)
      obs.obs_data_array_release(saved_array)
    end
  end
end

function script_unload()
  for _, hk in ipairs(HOTKEYS) do
    local entry = registered_hotkeys[hk.id]
    if entry ~= nil then
      obs.obs_hotkey_unregister(entry.callback)
    end
  end
  registered_hotkeys = {}

  if signal_source ~= nil then
    obs.obs_source_release(signal_source)
    signal_source = nil
  end

  if script_settings ~= nil then
    sync_epoch_counter(script_settings)
    obs.obs_data_release(script_settings)
    script_settings = nil
  end
end
