fix
After a crash of ADM's lifecycle service, the next one takes over about 15 seconds later. Before, it could take 40 seconds or more, because the new one kept exiting and Kubernetes waited longer before each restart.
