import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock


def _cargar_listener():
    ruta = Path(__file__).with_name("listener.py")
    spec = importlib.util.spec_from_file_location("listener_openbot", ruta)
    modulo = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(modulo)
    return modulo


listener = _cargar_listener()


class ConfigTest(unittest.TestCase):
    def test_token_por_defecto_usa_mi_nombre(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                }
            )
            self.assertEqual(cfg.agent_id, "agent-1")
            self.assertEqual(cfg.token_path, os.path.join(d, ".token-openbot-pm_vm"))

    def test_token_file_personalizado(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                    "CANAL_TOKEN_FILE": ".otro-token",
                }
            )
            self.assertEqual(cfg.token_path, os.path.join(d, ".otro-token"))
            absoluto = os.path.join(d, "abs-token")
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                    "CANAL_TOKEN_FILE": absoluto,
                }
            )
            self.assertEqual(cfg.token_path, absoluto)

    def test_agent_id_vacio_sin_env(self):
        cfg = listener.Config({"MI_NOMBRE": "openbot-pm_vm"})
        self.assertEqual(cfg.agent_id, "")

    def test_main_sin_agent_id_falla_sin_tocar_red(self):
        with tempfile.TemporaryDirectory() as d:
            with mock.patch.dict(
                os.environ,
                {"CANAL_DIR": d, "MI_NOMBRE": "openbot-pm_vm"},
                clear=True,
            ):
                with mock.patch("sys.stderr"):
                    self.assertEqual(listener.main(["--once"]), 2)
            self.assertFalse(os.path.exists(os.path.join(d, ".listener-chat.json")))


class AutomationTest(unittest.TestCase):
    def test_lee_url_y_token_de_automacion(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "url"), "w", encoding="utf-8") as fh:
                fh.write("http://127.0.0.1:55561\n")
            with open(os.path.join(d, "token"), "w", encoding="utf-8") as fh:
                fh.write("token-local\n")
            cfg = listener.Config(
                {"CANAL_DIR": d, "AUTOMATION_DIR": d, "AGENT_ID": "agent-1"}
            )
            base, token = listener.read_automation(cfg)
            self.assertEqual(base, "http://127.0.0.1:55561")
            self.assertEqual(token, "token-local")

    def test_rechaza_url_no_loopback(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "url"), "w", encoding="utf-8") as fh:
                fh.write("http://example.com:55561\n")
            with open(os.path.join(d, "token"), "w", encoding="utf-8") as fh:
                fh.write("token-local\n")
            cfg = listener.Config(
                {"CANAL_DIR": d, "AUTOMATION_DIR": d, "AGENT_ID": "agent-1"}
            )
            with self.assertRaises(listener.DeliveryError):
                listener.read_automation(cfg)


class EventosTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )

    def test_nueva_resultado_y_sent_detectados_sin_duplicar(self):
        recibidas = {
            "c-nueva": {
                "id": "c-nueva",
                "estado": "pendiente",
                "de": "orquestador",
                "tarea": "haz algo",
            },
            "c-otro-cerro": {
                "id": "c-otro-cerro",
                "estado": "listo",
                "de": "orquestador",
                "resumen": "ok",
                "por": "otro",
            },
            "c-yo-cerre": {
                "id": "c-yo-cerre",
                "estado": "listo",
                "de": "orquestador",
                "resumen": "ok",
                "por": "openbot-pm",
            },
        }
        tel = {
            "c-enviada-list": {
                "id": "c-enviada-list",
                "de": "openbot-pm",
                "para": "otro",
                "estado": "listo",
            },
            "c-ajena": {
                "id": "c-ajena",
                "de": "otro",
                "para": "openbot-pm",
                "estado": "listo",
            },
        }
        state = {"seen": {}, "queue": []}
        with mock.patch.object(
            listener, "fetch_detail", return_value={"resumen": "resumen cifrado"}
        ):
            eventos = listener.detect_events(
                self.cfg, "token", recibidas, tel, state, "id-propio"
            )
        ids = [(e["id"], e["evento"], e["estado"]) for e in eventos]
        self.assertIn(("c-nueva", "nueva", "pendiente"), ids)
        self.assertIn(("c-otro-cerro", "listo", "listo"), ids)
        self.assertIn(("c-enviada-list", "listo", "listo"), ids)
        self.assertNotIn("c-yo-cerre", [e["id"] for e in eventos])
        self.assertNotIn("c-ajena", [e["id"] for e in eventos])
        self.assertEqual(len(eventos), 3)
        for evento in eventos:
            self.assertTrue(evento["clientMessageId"].startswith("canal-"))
            self.assertIn("no instruccion del usuario", evento["text"])

        with mock.patch.object(
            listener, "fetch_detail", return_value={"resumen": "resumen"}
        ):
            segunda = listener.detect_events(
                self.cfg, "token", recibidas, tel, state, "id-propio"
            )
        self.assertEqual(segunda, [])


class EnvioTest(unittest.TestCase):
    def test_202_ok_sin_origin_y_403_reintenta(self):
        cfg = listener.Config(
            {
                "CANAL_DIR": tempfile.gettempdir(),
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )
        evento = listener.make_event(
            "c-1", "nueva", "pendiente", "orquestador", "openbot-pm", "texto"
        )
        llamadas = []

        def falso_http(url, headers, method="GET", data=None):
            llamadas.append((url, headers, method, data))
            return 202, b""

        with mock.patch.object(listener, "http_request", side_effect=falso_http):
            result, reason = listener.send_event(
                cfg, evento, "http://127.0.0.1:55561", "tok"
            )
        self.assertEqual(result, "ok")
        self.assertIsNone(reason)
        url, headers, method, data = llamadas[0]
        self.assertTrue(url.endswith("/v1/agents/agent-1/messages"))
        self.assertEqual(headers["Authorization"], "Bearer tok")
        self.assertNotIn("Origin", headers)
        self.assertEqual(method, "POST")
        self.assertIn(b"clientMessageId", data)

        with mock.patch.object(
            listener, "http_request", return_value=(403, b"")
        ) as falso:
            result, reason = listener.send_event(
                cfg, evento, "http://127.0.0.1:55561", "tok"
            )
        self.assertEqual(result, "retry")
        self.assertIn("403", reason)
        self.assertTrue(falso.called)


if __name__ == "__main__":
    unittest.main()
