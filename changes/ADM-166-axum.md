fix
The lifecycle service disconnects a client that never finishes sending its request, instead of keeping the connection open for good.
It keeps running when it is briefly out of file descriptors.
