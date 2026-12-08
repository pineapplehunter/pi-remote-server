package main

import (
	"net/http"
	"strings"
)

type hostPageView struct {
	Hosts                     []authHost
	Name, NameError, KeyError string
}

func (g *Gateway) showHosts(w http.ResponseWriter, status int, page hostPageView) {
	hosts, err := g.store.Hosts()
	if err != nil {
		http.Error(w, "Cannot list hosts", 500)
		return
	}
	page.Hosts = hosts
	body, err := render("hosts", page)
	if err != nil {
		http.Error(w, "Cannot display hosts", 500)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body))
}

func (g *Gateway) admin(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "GET":
		g.showHosts(w, http.StatusOK, hostPageView{})
	case "POST":
		if !originAllowed(r, g.config.PublicOrigin) {
			http.Error(w, "Forbidden origin", 403)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, authBodyLimit)
		if r.ParseForm() != nil {
			http.Error(w, "Invalid form", 400)
			return
		}
		switch r.PostForm.Get("action") {
		case "add":
			page := hostPageView{Name: r.PostForm.Get("name")}
			name := strings.TrimSpace(page.Name)
			switch {
			case name == "":
				page.NameError = "Enter a host name."
			case len(name) > 128:
				page.NameError = "Shorten the host name to at most 128 bytes."
			}
			if page.NameError != "" {
				g.showHosts(w, http.StatusBadRequest, page)
				return
			}
			// OpenSSH .pub files usually end with a user/host comment.
			const keyError = "Paste one complete ssh-ed25519 public key line from the host’s .pub file."
			line := strings.TrimSpace(r.PostForm.Get("key"))
			fields := strings.Fields(line)
			if len(fields) < 2 || strings.ContainsAny(line, "\r\n") {
				page.KeyError = keyError
				g.showHosts(w, http.StatusBadRequest, page)
				return
			}
			if _, err := g.store.AddHost(name, strings.Join(fields[:2], " ")); err != nil {
				switch err {
				case errHostNameTaken:
					page.NameError = "An enabled host already uses that name. Choose a different name."
					g.showHosts(w, http.StatusConflict, page)
				case errAuth:
					page.KeyError = keyError
					g.showHosts(w, http.StatusBadRequest, page)
				default:
					http.Error(w, "Cannot add host", 400)
				}
				return
			}
		case "disable", "delete":
			change := g.store.DisableHost
			if r.PostForm.Get("action") == "delete" {
				change = g.store.DeleteHost
			}
			if err := g.revokeHost(r.PostForm.Get("id"), change); err != nil {
				http.Error(w, "Cannot update host", 400)
				return
			}
		default:
			http.Error(w, "Unknown action", 400)
			return
		}
		http.Redirect(w, r, "/admin/hosts", http.StatusSeeOther)
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "Method not allowed", 405)
	}
}
func (g *Gateway) revokeHost(id string, change func(string) error) error {
	reg := g.registry
	reg.mu.Lock()
	defer reg.mu.Unlock()
	if err := change(id); err != nil {
		return err
	}
	for socket := range reg.agents {
		if socket.hostID == id {
			reg.disconnect(socket)
			socket.close(1008, "Host access revoked.")
		}
	}
	return nil
}
