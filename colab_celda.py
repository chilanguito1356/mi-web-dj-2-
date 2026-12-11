# === Pega esto en UNA celda de Google Colab (Entorno de ejecución > GPU T4) ===
# 1) Sube server.py al panel de archivos de Colab (carpeta /content) antes de ejecutar.

!pip install -q flask flask-cors demucs
!wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /content/cloudflared
!chmod +x /content/cloudflared

import subprocess, re, time

# Servidor Flask (puerto 8000)
servidor = subprocess.Popen(["python", "/content/server.py"], cwd="/content",
                            stdout=open("/content/server.log", "w"), stderr=subprocess.STDOUT)

# Túnel de Cloudflare
tunel = subprocess.Popen(["/content/cloudflared", "tunnel", "--url", "http://localhost:8000"],
                         stdout=subprocess.DEVNULL, stderr=open("/content/tunel.log", "w"))

url = None
for _ in range(30):
    time.sleep(1)
    m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open("/content/tunel.log").read())
    if m:
        url = m.group(0); break

print("\n>>> COPIA ESTA URL y pégala en el campo de arriba de tu app (Enter):\n")
print(url or "No apareció la URL, revisa /content/tunel.log")
print("\nDeja esta celda ejecutándose mientras uses la app.")
print("Si algo falla, el error detallado está en /content/server.log")
