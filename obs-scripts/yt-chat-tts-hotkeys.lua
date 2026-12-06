obs = obslua

local SIGNAL_SOURCE_DEFAULT = "YT Chat TTS Signal"
local signal_source_name = SIGNAL_SOURCE_DEFAULT
local signal_seq = 0
local signal_source = nil

math.randomseed(os.time())
local signal_epoch = string.format("%d-%06d", os.time(), math.random(0, 999999))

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
    else
      return signal_source
    end
  end

  local source = obs.obs_get_source_by_name(signal_source_name)
  if source ~= nil then
    signal_source = source
    return signal_source
  end

  local settings = obs.obs_data_create()
  obs.obs_data_set_int(settings, "color", 0)
  obs.obs_data_set_int(settings, "width", 2)
  obs.obs_data_set_int(settings, "height", 2)
  signal_source = obs.obs_source_create("color_source_v3", signal_source_name, settings, nil)
  obs.obs_data_release(settings)
  return signal_source
end

local function emit_signal(action)
  local source = ensure_signal_source()
  if source == nil then
    return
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

function script_update(settings)
  local configured = obs.obs_data_get_string(settings, "signal_source_name") or ""
  local trimmed = configured:match("^%s*(.-)%s*$") or ""
  local next_name = trimmed ~= "" and trimmed or SIGNAL_SOURCE_DEFAULT
  if next_name ~= signal_source_name then
    if signal_source ~= nil then
      obs.obs_source_release(signal_source)
      signal_source = nil
    end
    signal_source_name = next_name
  end
end

function script_load(settings)
  script_update(settings)
  for _, hk in ipairs(HOTKEYS) do
    local callback = make_callback(hk.action)
    local hotkey_id = obs.obs_hotkey_register_frontend(hk.id, hk.label, callback)
    local saved_array = obs.obs_data_get_array(settings, hk.id)
    obs.obs_hotkey_load(hotkey_id, saved_array)
    obs.obs_data_array_release(saved_array)
    registered_hotkeys[hk.id] = { id = hotkey_id, callback = callback }
  end
end

function script_save(settings)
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
end
