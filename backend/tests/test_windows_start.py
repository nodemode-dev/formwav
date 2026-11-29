import os

import pytest

from app.services import agent_lookup, winpty_relay

NPM_SHIM = (
    "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"
    'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n'
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n'
)
PROMPT = 'Hello\n\n(Looking at x" & echo hi & ", take %PATH%)'


@pytest.fixture
def npm_folder(tmp_path):
    npm = tmp_path / "npm"
    script = npm / "node_modules" / "@anthropic-ai" / "claude-code" / "cli.js"
    script.parent.mkdir(parents=True)
    script.write_text("")
    (npm / "claude.cmd").write_text(NPM_SHIM)
    nodejs = tmp_path / "nodejs"
    nodejs.mkdir()
    (nodejs / "node.exe").write_text("")
    return npm, script, nodejs


def test_an_npm_shim_starts_its_node_script_directly_with_every_word_kept_as_it_is(npm_folder):
    npm, script, nodejs = npm_folder
    env = {"PATH": os.pathsep.join([str(npm), str(nodejs)]), "COMSPEC": "C:/Windows/System32/cmd.exe"}
    words = [str(npm / "claude.cmd"), "-p", PROMPT, "--output-format", "stream-json"]
    assert agent_lookup.start_argv(words, env, "win32") == [str(nodejs / "node.exe"), str(script), "-p", PROMPT, "--output-format", "stream-json"]


def test_a_node_beside_the_shim_is_preferred(npm_folder):
    npm, script, _nodejs = npm_folder
    (npm / "node.exe").write_text("")
    assert agent_lookup.start_argv([str(npm / "claude.cmd"), "--version"], {"PATH": ""}, "win32") == [str(npm / "node.exe"), str(script), "--version"]


def test_a_shim_naming_a_program_of_its_own_starts_that_program(tmp_path):
    exe = tmp_path / "node_modules" / "tool" / "bin" / "tool.exe"
    exe.parent.mkdir(parents=True)
    exe.write_text("")
    (tmp_path / "tool.cmd").write_text('@ECHO off\r\n"%~dp0\\node_modules\\tool\\bin\\tool.exe"   %*\r\n')
    assert agent_lookup.start_argv([str(tmp_path / "tool.cmd"), PROMPT], {"PATH": ""}, "win32") == [str(exe), PROMPT]


def test_a_batch_file_gets_the_command_interpreter_only_with_words_it_passes_on_unchanged(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "C:/Windows/System32/cmd.exe"}
    assert agent_lookup.start_argv([str(bat), "--version", "plain words", "a=b,c:d/e.f"], env, "win32") == [
        "C:/Windows/System32/cmd.exe", "/c", str(bat), "--version", "plain words", "a=b,c:d/e.f"]
    for word in ("two\nlines", "say \"hi\"", "100%", "%PATH%", "x|y", "^", "tab\x7f", "nul\x00", "bell\x07", "esc\x1b"):
        with pytest.raises(agent_lookup.UnsafeWords):
            agent_lookup.start_argv([str(bat), word], env, "win32")


@pytest.mark.parametrize("char", list("&|<>^()!%\""))
def test_the_command_interpreter_refuses_its_special_characters_quoted_or_not(tmp_path, char):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    for word in (f"a{char}b", f"a {char} b", f"{char}", f"with space {char}"):
        with pytest.raises(agent_lookup.UnsafeWords, match="standard input or a file"):
            agent_lookup.start_argv([str(bat), "--flag", word], env, "win32")


def test_a_refused_word_is_an_os_error_with_a_plain_message(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    with pytest.raises(OSError) as err:
        agent_lookup.start_argv([str(bat), "a & b"], {"PATH": "", "COMSPEC": "cmd.exe"}, "win32")
    assert isinstance(err.value, agent_lookup.UnsafeWords) and "&" in str(err.value)


def test_a_batch_file_named_with_trailing_dots_spaces_or_a_stream_name_is_still_a_batch_file(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    for name in (f"{bat}.", f"{bat}. .", str(tmp_path / "tool.BAT"), f"{bat}::$DATA", str(tmp_path / "tool.CmD..")):
        assert agent_lookup.start_argv([name, "--version"], env, "win32") == ["cmd.exe", "/c", name, "--version"]
        with pytest.raises(agent_lookup.UnsafeWords):
            agent_lookup.start_argv([name, "a&b"], env, "win32")
    assert agent_lookup.start_argv([str(tmp_path / "tool.exe"), "a&b"], env, "win32") == [str(tmp_path / "tool.exe"), "a&b"]


def test_a_quoted_program_path_allows_no_other_quoted_word(tmp_path):
    folder = tmp_path / "with space"
    folder.mkdir()
    bat = folder / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    assert agent_lookup.start_argv([str(bat), "--version", "plain"], env, "win32") == ["cmd.exe", "/c", str(bat), "--version", "plain"]
    for word in ("plain words", "", "a\tb", "a & b"):
        with pytest.raises(agent_lookup.UnsafeWords):
            agent_lookup.start_argv([str(bat), word], env, "win32")
    at = tmp_path / "at @ space"
    at.mkdir()
    (at / "tool.bat").write_text("@echo off\r\n")
    with pytest.raises(agent_lookup.UnsafeWords):
        agent_lookup.start_argv([str(at / "tool.bat"), "--version"], env, "win32")


def test_a_shim_whose_node_cannot_be_found_falls_back_to_the_checked_interpreter(npm_folder):
    npm, _script, _nodejs = npm_folder
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    assert agent_lookup.start_argv([str(npm / "claude.cmd"), "--version"], env, "win32") == ["cmd.exe", "/c", str(npm / "claude.cmd"), "--version"]
    with pytest.raises(agent_lookup.UnsafeWords):
        agent_lookup.start_argv([str(npm / "claude.cmd"), "-p", PROMPT], env, "win32")


def test_the_windows_terminal_starts_an_npm_shim_as_its_node_script(npm_folder, monkeypatch):
    npm, script, nodejs = npm_folder
    monkeypatch.setenv("PATH", os.pathsep.join([str(npm), str(nodejs)]))
    assert winpty_relay.runnable([str(npm / "claude.cmd"), "--mcp-config", "{}"]) == [str(nodejs / "node.exe"), str(script), "--mcp-config", "{}"]
    assert winpty_relay.runnable(["C:/Program Files/PowerShell/7/pwsh.exe", "-NoLogo"]) == ["C:/Program Files/PowerShell/7/pwsh.exe", "-NoLogo"]


def test_starting_on_macos_and_linux_is_unchanged():
    argv = agent_lookup.start_argv(["/usr/local/bin/claude", "-p", PROMPT], {"SHELL": "/bin/zsh"}, "darwin")
    assert argv[:3] == ["/bin/zsh", "-l", "-c"] and argv[3].startswith("exec /usr/local/bin/claude -p '")
